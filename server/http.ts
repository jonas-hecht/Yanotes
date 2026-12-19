import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { isValidId } from '../shared/notes.ts';
import type { ErrorBody, NoteWithContent, ServerEvent, SessionInfo } from '../shared/types.ts';
import { Auth } from './auth.ts';
import { errMsg, type Logger } from './log.ts';
import { HttpError, type NotesService } from './service.ts';

export interface ServerOptions {
  service: NotesService;
  password: string;
  version: string;
  staticDir: string | null;
  log: Logger;
  /** Interval of SSE keep-alive pings (tests use a short one). */
  pingMs?: number;
}

const MAX_NOTE_BYTES = 5 * 1024 * 1024;

const idParam = z.object({ id: z.string().refine(isValidId, 'invalid note id') });
const clientFields = {
  clientId: z.string().min(8).max(64),
  device: z.string().max(100).default('Unknown device'),
};
const saveBody = z.object({
  ...clientFields,
  baseRev: z.number().int().min(0),
  title: z.string().max(500).optional(),
  content: z.string(),
  keepLock: z.boolean().optional(),
});
const lockBody = z.object({ ...clientFields, force: z.boolean().optional(), knownRev: z.number().int().min(0).optional() });
const unlockBody = z.object({
  clientId: clientFields.clientId,
  device: clientFields.device,
  title: z.string().max(500).optional(),
  content: z.string().optional(),
  baseRev: z.number().int().min(0).optional(),
});

export async function createServer(opts: ServerOptions): Promise<FastifyInstance> {
  const { service, log } = opts;
  const auth = new Auth(opts.password, service.repo.secret);
  const server = Fastify({ trustProxy: true, logger: false, bodyLimit: MAX_NOTE_BYTES * 2, forceCloseConnections: true });
  await server.register(fastifyCookie);

  server.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: 'Invalid input', code: 'invalid', details: z.prettifyError(err) });
    }
    if (err instanceof HttpError) {
      const body: ErrorBody = { error: err.message, code: err.code, note: err.note };
      return reply.code(err.statusCode).send(body);
    }
    const status = err.statusCode ?? 500;
    if (status >= 500) log.error(`${req.method} ${req.url} failed: ${errMsg(err)}`);
    return reply.code(status).send({ error: errMsg(err) });
  });

  // Everything below /api requires the password, except these.
  const open = new Set(['/api/health', '/api/session', '/api/login', '/api/logout']);
  server.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const path = req.url.split('?')[0];
    if (!path.startsWith('/api/') || open.has(path)) return;
    if (!auth.isAuthenticated(req)) {
      return reply.code(401).send({ error: 'Login required', code: 'auth' } satisfies ErrorBody);
    }
  });

  // ---------------------------------------------------------------- session

  server.get('/api/health', async () => ({ ok: true, version: opts.version }));

  server.get('/api/session', async (req): Promise<SessionInfo> => ({
    authenticated: auth.isAuthenticated(req),
    version: opts.version,
  }));

  server.post('/api/login', async (req, reply) => {
    const { password } = z.object({ password: z.string().max(1000) }).parse(req.body);
    if (!auth.checkPassword(password)) {
      await new Promise((r) => setTimeout(r, 750)); // slow down guessing
      log.warn(`Failed login from ${req.ip}`);
      return reply.code(401).send({ error: 'Wrong password', code: 'auth' } satisfies ErrorBody);
    }
    auth.login(req, reply);
    log.info(`Login from ${req.ip}`);
    return { authenticated: true, version: opts.version } satisfies SessionInfo;
  });

  server.post('/api/logout', async (_req, reply) => {
    auth.logout(reply);
    return { authenticated: false, version: opts.version } satisfies SessionInfo;
  });

  // ---------------------------------------------------------------- notes

  server.get('/api/notes', async () => service.list());

  /** Several notes with content in one request (initial sync). */
  server.post('/api/notes/batch', async (req) => {
    const { ids } = z.object({ ids: z.array(z.string()).max(1000) }).parse(req.body);
    const out: NoteWithContent[] = [];
    for (const id of ids) {
      if (!service.repo.get(id)) continue;
      out.push(service.get(id));
    }
    return out;
  });

  server.get('/api/notes/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    return service.get(id);
  });

  server.put('/api/notes/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    const body = saveBody.parse(req.body);
    if (Buffer.byteLength(body.content) > MAX_NOTE_BYTES) throw new HttpError(413, 'Note too large', 'invalid');
    return service.save(id, body);
  });

  server.delete('/api/notes/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = z.object({ clientId: clientFields.clientId, baseRev: z.coerce.number().int().min(1) }).parse(req.query);
    service.remove(id, q.clientId, q.baseRev);
    return reply.code(204).send();
  });

  server.post('/api/notes/:id/lock', async (req) => {
    const { id } = idParam.parse(req.params);
    const body = lockBody.parse(req.body);
    return service.lock(id, body.clientId, body.device, body.force ?? false, body.knownRev);
  });

  /** Ends editing. Also used with navigator.sendBeacon (fire-and-forget) when a page is closed. */
  server.post('/api/notes/:id/unlock', async (req) => {
    const { id } = idParam.parse(req.params);
    const body = unlockBody.parse(typeof req.body === 'string' ? JSON.parse(req.body) : req.body);
    if (body.content !== undefined && body.baseRev !== undefined && service.repo.get(id)) {
      try {
        service.save(id, { clientId: body.clientId, device: body.device, baseRev: body.baseRev, title: body.title, content: body.content });
      } catch (err) {
        log.warn(`Final save of ${id} on unlock rejected: ${errMsg(err)}`);
      }
    }
    service.unlock(id, body.clientId);
    return { ok: true };
  });

  // ---------------------------------------------------------------- live events (SSE)

  server.get('/api/events', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (e: ServerEvent | { type: 'ping' }) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.write('retry: 3000\n\n');
    send({ type: 'hello', notes: service.list(), lockTtlMs: service.locks.ttlMs, version: opts.version });
    const off = service.onEvent(send);
    // a real event (not a comment), so the browser can detect a dead connection
    const ping = setInterval(() => send({ type: 'ping' }), opts.pingMs ?? 15_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      off();
    });
  });

  // sendBeacon may send text/plain
  server.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  // ---------------------------------------------------------------- static UI

  if (opts.staticDir && existsSync(opts.staticDir)) {
    await server.register(fastifyStatic, {
      root: opts.staticDir,
      wildcard: true,
      // the build writes .br/.gz versions of the files (vite.config.ts)
      preCompressed: true,
      setHeaders: (res, path) => {
        if (/[/\\]assets[/\\]/.test(path)) res.header('Cache-Control', 'public, max-age=31536000, immutable');
        else res.header('Cache-Control', 'no-cache');
      },
    });
  }

  return server;
}
