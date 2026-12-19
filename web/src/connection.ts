import type { ServerEvent } from '../../shared/types.ts';
import { getSession } from './api.ts';
import { ApiError, type SyncEngine } from './sync.ts';

/** Without any event (the server pings every 15 s) for this long, the connection is considered dead. */
const DEAD_AFTER_MS = 40_000;
const RETRY_MS = 4_000;

/**
 * Live connection to the server (Server-Sent Events). Feeds the sync engine and detects when the
 * connection is lost – mobile browsers silently drop background connections.
 */
export class Connection {
  private readonly engine: SyncEngine;
  private es: EventSource | null = null;
  private lastEventAt = 0;
  private watchdog: number | null = null;
  private retry: number | null = null;
  private stopped = true;

  constructor(engine: SyncEngine) {
    this.engine = engine;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
    this.watchdog = window.setInterval(() => {
      if (this.es && Date.now() - this.lastEventAt > DEAD_AFTER_MS) this.lost();
    }, 5000);
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('online', this.onOnline);
    window.addEventListener('pagehide', this.onPageHide);
  }

  stop(): void {
    this.stopped = true;
    this.es?.close();
    this.es = null;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.retry) clearTimeout(this.retry);
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('pagehide', this.onPageHide);
  }

  /** Reconnects now (after login, or when the page becomes visible again). */
  reconnect(): void {
    if (this.stopped) return;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.connect();
  }

  private connect(): void {
    this.es?.close();
    this.lastEventAt = Date.now();
    const es = new EventSource('api/events');
    this.es = es;
    const on = (type: ServerEvent['type'] | 'ping') =>
      es.addEventListener(type, (ev) => {
        if (this.es !== es) return;
        this.lastEventAt = Date.now();
        if (type === 'ping') return;
        const data = JSON.parse((ev as MessageEvent).data as string) as ServerEvent;
        Promise.resolve(this.engine.handle(data)).catch((err) => {
          console.error('Sync failed', err);
          if (err instanceof ApiError && err.status === 0) this.lost();
        });
      });
    on('hello');
    on('note');
    on('deleted');
    on('lock');
    on('ping');
    es.onerror = () => {
      if (this.es !== es) return;
      this.lost();
    };
  }

  private lost(): void {
    this.es?.close();
    this.es = null;
    this.engine.disconnected();
    if (this.retry || this.stopped) return;
    // EventSource cannot tell why it failed: find out whether a login is needed
    void getSession()
      .then((s) => {
        if (!s.authenticated) this.engine.setAuthRequired();
      })
      .catch(() => undefined);
    this.retry = window.setTimeout(() => {
      this.retry = null;
      if (!this.engine.authRequired) this.connect();
    }, RETRY_MS);
  }

  private onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      this.engine.pageHidden();
    } else if (!this.engine.online || Date.now() - this.lastEventAt > 20_000) {
      this.reconnect(); // the connection was probably dropped while in the background
    }
  };

  private onOnline = () => {
    if (!this.engine.online) this.reconnect();
  };

  private onPageHide = () => this.engine.pageUnload();
}
