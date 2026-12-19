import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../server/http.ts';
import { LockManager } from '../server/locks.ts';
import { nullLogger } from '../server/log.ts';
import { NoteRepo } from '../server/repo.ts';
import { NotesService } from '../server/service.ts';
import { LOCK_TTL_MS, type ErrorBody, type ServerEvent } from '../shared/types.ts';
import { ApiError, SyncEngine, type LocalNote, type Notice, type NoteStorage, type Transport } from '../web/src/sync.ts';

export const PASSWORD = 'secret';

export interface Env {
  dir: string;
  clock: { now: () => number; advance: (ms: number) => void };
  repo: NoteRepo;
  locks: LockManager;
  service: NotesService;
  server: FastifyInstance;
  cookie: string;
  close: () => Promise<void>;
}

export async function setup(): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), 'yanotes-test-'));
  let t = 1_700_000_000_000;
  const clock = { now: () => t, advance: (ms: number) => void (t += ms) };
  const repo = new NoteRepo(dir, clock.now);
  repo.open();
  const locks = new LockManager(LOCK_TTL_MS, clock.now);
  const service = new NotesService(repo, locks, nullLogger);
  const server = await createServer({ service, password: PASSWORD, version: 'test', staticDir: null, log: nullLogger });
  const res = await server.inject({ method: 'POST', url: '/api/login', payload: { password: PASSWORD } });
  const c = res.cookies[0];
  return {
    dir,
    clock,
    repo,
    locks,
    service,
    server,
    cookie: `${c.name}=${c.value}`,
    close: async () => {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export class MemoryStorage implements NoteStorage {
  data = new Map<string, LocalNote>();
  async loadAll() {
    return [...this.data.values()].map((n) => ({ ...n }));
  }
  async put(n: LocalNote) {
    this.data.set(n.id, { ...n });
  }
  async delete(id: string) {
    this.data.delete(id);
  }
  async clear() {
    this.data.clear();
  }
}

/** A browser tab: a SyncEngine talking to the in-process server, with a switch for the network. */
export class TestClient {
  readonly engine: SyncEngine;
  readonly storage: MemoryStorage;
  readonly notices: Notice[] = [];
  network = false;
  private started = false;
  private off: (() => void) | null = null;
  private readonly env: Env;

  constructor(env: Env, name: string, storage = new MemoryStorage()) {
    this.env = env;
    this.storage = storage;
    const transport: Transport = {
      request: async <T>(method: string, path: string, body?: unknown): Promise<T> => {
        if (!this.network) throw new ApiError(0, 'Server not reachable');
        const res = await env.server.inject({
          method: method as 'GET',
          url: `/api/${path}`,
          payload: body as object | undefined,
          headers: { cookie: env.cookie },
        });
        const json = res.body ? (JSON.parse(res.body) as ErrorBody) : {};
        if (res.statusCode >= 400) {
          const e = json as ErrorBody;
          throw new ApiError(res.statusCode, e.error, e.code, e.note);
        }
        return json as T;
      },
    };
    this.engine = new SyncEngine({
      transport,
      storage,
      device: () => name,
      clock: env.clock.now,
      pushDebounceMs: 0,
    });
    this.engine.onNotice((n) => this.notices.push(n));
  }

  async connect(): Promise<void> {
    if (!this.started) {
      this.started = true;
      await this.engine.init();
    }
    this.network = true;
    // events reach the client asynchronously, like over the wire
    this.off = this.env.service.onEvent((ev: ServerEvent) => {
      setImmediate(() => {
        if (this.network) void this.engine.handle(ev);
      });
    });
    await this.engine.connected({ notes: this.env.service.list(), lockTtlMs: this.env.locks.ttlMs });
    await settle();
  }

  disconnect(): void {
    this.network = false;
    this.off?.();
    this.off = null;
    this.engine.disconnected();
  }

  content(id: string): string | undefined {
    return this.engine.view(id)?.content;
  }
}

/** Lets timers (debounced uploads), requests and events run. */
export async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 5));
}
