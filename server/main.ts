import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LOCK_TTL_MS } from '../shared/types.ts';
import { createServer } from './http.ts';
import { LockManager } from './locks.ts';
import { createLogger, type LogLevel } from './log.ts';
import { NoteRepo } from './repo.ts';
import { NotesService } from './service.ts';

const root = resolve(import.meta.dirname, '..');
// Local runs read ./.env; in Docker the variables come from compose's env_file.
const envFile = resolve(process.env.ENV_FILE ?? join(root, '.env'));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
const log = createLogger((env.LOG_LEVEL ?? 'info') as LogLevel);
const version = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
const dataDir = resolve(env.DATA_DIR ?? join(root, 'data'));
const port = Number(env.PORT ?? 8080);
const host = env.HOST ?? '0.0.0.0';
const staticDir = env.STATIC_DIR ?? join(root, 'dist', 'web');
const scanEveryMs = Number(env.SCAN_INTERVAL_S ?? 5) * 1000;

const password = env.YANOTES_PASSWORD;
if (!password) {
  log.error('YANOTES_PASSWORD is not set. Put it into the .env file (see .env.example).');
  process.exit(1);
}

const repo = new NoteRepo(dataDir);
try {
  repo.open();
} catch (err) {
  log.error(
    `Cannot open the data directory ${dataDir}: ${(err as Error).message}. ` +
      `It must be writable for the user Yanotes runs as (uid ${process.getuid?.() ?? '?'}).`,
  );
  process.exit(1);
}

const service = new NotesService(repo, new LockManager(LOCK_TTL_MS), log);
const server = await createServer({ service, password, version, staticDir, log });

let lastScan = Date.now();
const timer = setInterval(() => {
  try {
    const scan = scanEveryMs > 0 && Date.now() - lastScan >= scanEveryMs;
    if (scan) lastScan = Date.now();
    service.tick(scan);
  } catch (err) {
    log.error('Housekeeping failed', err);
  }
}, 1000);

await server.listen({ port, host });
log.info(`Yanotes ${version} listening on http://${host}:${port} (notes: ${repo.notesDir}, ${repo.list().length} notes)`);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`Received ${signal}, shutting down`);
  clearInterval(timer);
  await server.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (err) => log.error('Unhandled rejection', err));
