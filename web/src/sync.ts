import { conflictCopyTitle, excerptOf, newId, titleOf } from '../../shared/notes.ts';
import {
  LOCK_RENEW_MS,
  LOCK_TTL_MS,
  type ErrorCode,
  type LockInfo,
  type LockResponse,
  type NoteMeta,
  type NoteWithContent,
  type SaveResponse,
  type ServerEvent,
} from '../../shared/types.ts';

/**
 * Offline-first sync of the notes between this browser tab and the server.
 *
 * Rules that keep conflicts from happening:
 * - A note that was never uploaded (rev 0) only exists here: it can always be edited, also offline.
 * - A note that exists on the server can only be changed while this tab holds its lock. The lock is taken
 *   implicitly with the first change (the note is only offered for editing while the server is reachable
 *   and nobody else holds the lock). It is a lease that is renewed while editing; without renewal (offline,
 *   tab frozen) the server drops it after LOCK_TTL_MS. Editing stops a few seconds before that on this
 *   side, so the server never gives the lock to someone else while this tab still considers itself the
 *   editor. After a minute without input the lock is handed back, so other devices can edit.
 * - Every upload names the revision it is based on; the server rejects it if the note changed meanwhile
 *   or someone else holds the lock.
 *
 * The only situation the rules cannot prevent: changes made right before the connection was lost and
 * someone else edits the note before they reach the server (or takes the lock over on purpose). Such
 * changes are never merged or dropped – they are kept as a separate note ("conflicted copy").
 */

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | undefined;
  readonly note: NoteMeta | undefined;
  /** status 0 = server not reachable */
  constructor(status: number, message: string, code?: ErrorCode, note?: NoteMeta) {
    super(message);
    this.status = status;
    this.code = code;
    this.note = note;
  }
}

export interface Transport {
  request<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T>;
  /** Fire-and-forget request that is still sent while the page closes. */
  beacon?(path: string, body: unknown): void;
}

export interface LocalNote {
  id: string;
  /** As entered; may be empty. */
  title: string;
  content: string;
  /** Server revision title and content are based on; 0 = never uploaded. */
  rev: number;
  /** Title or content have changes the server does not have yet. */
  dirty: boolean;
  createdAt: number;
  updatedAt: number;
  /** For a conflicted copy: the note it was split off from. Only known on the device that made the copy. */
  conflictOf?: string;
}

export interface NoteStorage {
  loadAll(): Promise<LocalNote[]>;
  put(n: LocalNote): Promise<void>;
  delete(id: string): Promise<void>;
  clear(): Promise<void>;
}

export type NoteState =
  /** never uploaded, only on this device – editable */
  | 'local'
  /** this tab holds the lock – editable */
  | 'editing'
  /** another device is editing */
  | 'locked'
  /** on the server, nobody editing – editable while online (the first change takes the lock) */
  | 'synced';

export interface NoteView {
  id: string;
  /** As entered; may be empty. */
  title: string;
  /** What to show for the note: its title, or the first line of the text if it has none. */
  label: string;
  excerpt: string;
  content: string;
  rev: number;
  dirty: boolean;
  createdAt: number;
  updatedAt: number;
  state: NoteState;
  editable: boolean;
  /** Lock on the server (may be this tab's own). */
  lock: LockInfo | null;
  /** The note this one is a conflicted copy of, while that still exists. */
  conflictOf: string | null;
}

export interface Notice {
  kind: 'info' | 'warn' | 'error';
  message: string;
  /** A note the message refers to (e.g. a conflicted copy), to offer opening it. */
  noteId?: string;
  /** `noteId` is a conflicted copy that can be compared with the note it was split off from. */
  comparable?: boolean;
}

export type EditResult = 'ok' | 'locked' | 'offline' | 'missing';
export type DeleteResult = 'ok' | 'locked' | 'offline' | 'stale';

export interface SyncOptions {
  transport: Transport;
  storage: NoteStorage;
  device: () => string;
  clientId?: string;
  /** Monotonic clock for lock leases. */
  clock?: () => number;
  /** The lock is handed back after this long without input, so other devices can edit the note. */
  idleReleaseMs?: number;
  pushDebounceMs?: number;
}

/** Editing stops this long before the server would drop the lock. */
const LEASE_MARGIN_MS = 5_000;
const PERSIST_DEBOUNCE_MS = 300;

export class SyncEngine {
  readonly clientId: string;
  /** Connected to the server's event stream and initial sync done. */
  online = false;
  /** The server answered "login required". */
  authRequired = false;
  /** The note shown in the editor. */
  openId: string | null = null;
  /** Version of the server, from the last connect. */
  serverVersion = '';

  private readonly transport: Transport;
  private readonly storage: NoteStorage;
  private readonly device: () => string;
  private readonly clock: () => number;
  private readonly idleReleaseMs: number;
  private readonly pushDebounceMs: number;

  private notes = new Map<string, LocalNote>();
  private meta = new Map<string, NoteMeta>();
  private derived = new Map<string, { content: string; title: string; label: string; excerpt: string }>();
  private lockTtlMs = LOCK_TTL_MS;
  /** The note whose lock this tab holds, and until when (monotonic clock) it may rely on it. */
  private lease: { id: string; until: number } | null = null;
  /** The note the user is editing (kept while offline; the lock is re-acquired on reconnect). */
  private editing: string | null = null;
  /** Note whose lock is being requested because of a change. */
  private claiming: string | null = null;
  private lastInput = 0;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private leaseTimer: ReturnType<typeof setTimeout> | null = null;
  private pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private inflight = new Map<string, { title: string; content: string; promise: Promise<void> }>();
  private pushAgain = new Set<string>();
  private listeners = new Set<() => void>();
  private noticeListeners = new Set<(n: Notice) => void>();

  constructor(opts: SyncOptions) {
    this.transport = opts.transport;
    this.storage = opts.storage;
    this.device = opts.device;
    this.clientId = opts.clientId ?? newId();
    this.clock = opts.clock ?? (() => performance.now());
    this.idleReleaseMs = opts.idleReleaseMs ?? 60_000;
    this.pushDebounceMs = opts.pushDebounceMs ?? 600;
  }

  async init(): Promise<void> {
    for (const n of await this.storage.loadAll()) {
      // stored before titles were separate from the text: keeps showing its first line
      n.title ??= '';
      if (!this.notes.has(n.id)) this.notes.set(n.id, n);
    }
    this.emit();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onNotice(fn: (n: Notice) => void): () => void {
    this.noticeListeners.add(fn);
    return () => this.noticeListeners.delete(fn);
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }

  private notice(n: Notice): void {
    for (const l of this.noticeListeners) l(n);
  }

  // ---------------------------------------------------------------- views

  has(id: string): boolean {
    return this.notes.has(id);
  }

  hasLease(id: string): boolean {
    return this.lease !== null && this.lease.id === id && this.clock() < this.lease.until;
  }

  /** Remaining time of this tab's lock as far as it knows without contact to the server. */
  leaseRemainingMs(id: string): number | null {
    if (!this.lease || this.lease.id !== id) return null;
    return Math.max(0, this.lease.until - this.clock());
  }

  /** The user wants to edit this note (even while the lock is temporarily lost offline). */
  isEditing(id: string): boolean {
    return this.editing === id;
  }

  /** Changes are accepted: a note only on this device, one whose lock this tab holds, or one it can take. */
  canEdit(id: string): boolean {
    const n = this.notes.get(id);
    return !!n && (n.rev === 0 || this.hasLease(id) || this.canClaim(id));
  }

  /** A synced note nobody (else) is editing, while the server is reachable: the first change takes the lock. */
  private canClaim(id: string): boolean {
    if (!this.online || this.authRequired) return false;
    const lock = this.meta.get(id)?.lock;
    return !lock || lock.clientId === this.clientId;
  }

  state(id: string): NoteState {
    const n = this.notes.get(id);
    if (!n || n.rev === 0) return 'local';
    if (this.hasLease(id)) return 'editing';
    const lock = this.meta.get(id)?.lock;
    if (lock && lock.clientId !== this.clientId) return 'locked';
    return 'synced';
  }

  view(id: string): NoteView | undefined {
    const n = this.notes.get(id);
    if (!n) return undefined;
    let d = this.derived.get(id);
    if (!d || d.content !== n.content || d.title !== n.title) {
      const titled = n.title.trim() !== '';
      d = {
        content: n.content,
        title: n.title,
        label: titled ? n.title.trim() : titleOf(n.content),
        excerpt: excerptOf(n.content, !titled),
      };
      this.derived.set(id, d);
    }
    return {
      id,
      title: n.title,
      label: d.label,
      excerpt: d.excerpt,
      content: n.content,
      rev: n.rev,
      dirty: n.dirty,
      createdAt: n.createdAt,
      updatedAt: n.updatedAt,
      state: this.state(id),
      editable: this.canEdit(id),
      lock: this.meta.get(id)?.lock ?? null,
      conflictOf: n.conflictOf && this.notes.has(n.conflictOf) ? n.conflictOf : null,
    };
  }

  /** All notes, most recently changed first. */
  list(): NoteView[] {
    return [...this.notes.keys()]
      .map((id) => this.view(id)!)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.label.localeCompare(b.label));
  }

  pendingCount(): number {
    let c = 0;
    for (const n of this.notes.values()) if (n.dirty && (n.rev > 0 || hasText(n))) c++;
    return c;
  }

  // ---------------------------------------------------------------- connection

  /** The event stream (re)connected: reconcile with the server's list. */
  async connected(hello: { notes: NoteMeta[]; lockTtlMs: number; version?: string }): Promise<void> {
    this.authRequired = false;
    this.lockTtlMs = hello.lockTtlMs;
    this.serverVersion = hello.version ?? '';
    this.meta = new Map(hello.notes.map((m) => [m.id, m]));

    for (const n of [...this.notes.values()]) {
      if (n.rev > 0 && !this.meta.has(n.id)) this.remoteDeleted(n.id);
    }
    for (const m of hello.notes) this.adoptTitle(m);
    const outdated = hello.notes.filter((m) => (this.notes.get(m.id)?.rev ?? -1) < m.rev).map((m) => m.id);
    try {
      for (let i = 0; i < outdated.length; i += 50) {
        const batch = await this.transport.request<NoteWithContent[]>('POST', 'notes/batch', { ids: outdated.slice(i, i + 50) });
        for (const r of batch) this.remoteNote(r.note, r.content);
      }
    } catch (err) {
      if (this.handleRequestError(err)) return;
      throw err;
    }
    this.online = true;
    const leaseLock = this.lease ? this.meta.get(this.lease.id)?.lock : null;
    if (this.lease && leaseLock && leaseLock.clientId !== this.clientId) this.checkLease(this.lease.id); // taken over
    this.emit();

    if (this.editing && (this.notes.get(this.editing)?.rev ?? 0) > 0) await this.acquire(this.editing, false, true);
    for (const n of this.notes.values()) if (n.dirty) this.schedulePush(n.id, 0);
  }

  /** The server wants a login. */
  setAuthRequired(required = true): void {
    this.authRequired = required;
    if (required) this.online = false;
    this.emit();
  }

  disconnected(): void {
    if (!this.online) return;
    this.online = false;
    this.emit();
  }

  handle(ev: ServerEvent): void | Promise<void> {
    switch (ev.type) {
      case 'hello':
        return this.connected(ev);
      case 'note':
        this.meta.set(ev.note.id, ev.note);
        this.remoteNote(ev.note, ev.content);
        this.checkLease(ev.note.id);
        break;
      case 'deleted':
        this.meta.delete(ev.id);
        this.remoteDeleted(ev.id);
        break;
      case 'lock': {
        const m = this.meta.get(ev.id);
        if (m) this.meta.set(ev.id, { ...m, lock: ev.lock });
        this.checkLease(ev.id);
        // a change waiting for another device to finish editing
        if (!ev.lock && this.notes.get(ev.id)?.dirty) this.schedulePush(ev.id, 0);
        break;
      }
    }
    this.emit();
  }

  // ---------------------------------------------------------------- user actions

  create(content = '', title = '', conflictOf?: string): string {
    const now = Date.now();
    const n: LocalNote = { id: newId(), title, content, rev: 0, dirty: true, createdAt: now, updatedAt: now, ...(conflictOf ? { conflictOf } : {}) };
    this.notes.set(n.id, n);
    this.persistNow(n);
    if (hasText(n)) this.schedulePush(n.id);
    this.emit();
    return n.id;
  }

  /** A change of the text. Ignored (returns false) when the note may not be edited. */
  edit(id: string, content: string): boolean {
    return this.change(id, { content });
  }

  /** A change of the title. Ignored (returns false) when the note may not be edited. */
  rename(id: string, title: string): boolean {
    return this.change(id, { title });
  }

  private change(id: string, patch: { title?: string; content?: string }): boolean {
    const n = this.notes.get(id);
    if (!n || !this.canEdit(id)) return false;
    this.lastInput = this.clock();
    const title = patch.title ?? n.title;
    const content = patch.content ?? n.content;
    if (n.title === title && n.content === content) return true;
    n.title = title;
    n.content = content;
    n.dirty = true;
    n.updatedAt = Date.now();
    this.persistSoon(n);
    if (n.rev > 0 && !this.hasLease(id)) this.claim(id);
    this.schedulePush(id);
    this.emit();
    return true;
  }

  /** Takes the lock of a synced note because of a change (already applied locally). */
  private claim(id: string): void {
    if (this.editing !== id) {
      if (this.editing) void this.stopEditing(this.editing);
      this.editing = id;
    }
    if (this.claiming === id) return;
    this.claiming = id;
    void this.acquire(id, false, true).finally(() => {
      if (this.claiming === id) this.claiming = null;
    });
  }

  /** Activity in the editor without a change (cursor movement), keeps the lock from idling out. */
  touch(): void {
    this.lastInput = this.clock();
  }

  /** The editor shows another note (or none). */
  open(id: string | null): void {
    const prev = this.openId;
    if (prev === id) return;
    this.openId = id;
    if (prev) void this.leave(prev);
    if (id && this.notes.get(id)?.rev === 0) {
      this.editing = id; // a new note is edited right away
      this.lastInput = this.clock();
    }
    this.emit();
  }

  /** Acquires the lock of a synced note explicitly (with `force`: takes it over from another device). */
  async startEditing(id: string, force = false): Promise<EditResult> {
    const n = this.notes.get(id);
    if (!n) return 'missing';
    if (this.editing && this.editing !== id) await this.stopEditing(this.editing);
    this.editing = id;
    this.lastInput = this.clock();
    if (n.rev === 0) {
      this.emit();
      return 'ok';
    }
    const res = await this.acquire(id, force, false);
    if (res !== 'ok' && res !== 'offline') this.editing = null;
    if (res === 'offline') this.editing = null; // not editable offline; nothing to resume
    this.emit();
    return res;
  }

  /** Uploads pending changes and releases the lock. */
  async stopEditing(id: string): Promise<void> {
    if (this.editing === id) this.editing = null;
    if (!this.editing) this.stopHeartbeat();
    await this.flush(id);
    const held = this.lease?.id === id;
    if (held) this.setLease(null);
    this.emit();
    if (held && this.online) {
      try {
        await this.transport.request('POST', `notes/${id}/unlock`, { clientId: this.clientId, device: this.device() });
      } catch (err) {
        if (!this.handleRequestError(err)) throw err;
      }
    }
  }

  async remove(id: string): Promise<DeleteResult> {
    await this.inflight.get(id)?.promise;
    const n = this.notes.get(id);
    if (!n) return 'ok';
    if (n.rev > 0) {
      if (!this.online) return 'offline';
      try {
        await this.transport.request('DELETE', `notes/${id}?clientId=${encodeURIComponent(this.clientId)}&baseRev=${n.rev}`);
      } catch (err) {
        if (err instanceof ApiError && err.code === 'locked') {
          if (err.note) this.meta.set(id, err.note);
          this.emit();
          return 'locked';
        }
        if (err instanceof ApiError && err.code === 'stale') {
          await this.refetch(id);
          return 'stale';
        }
        if (!(err instanceof ApiError && err.status === 404)) {
          if (this.handleRequestError(err)) return 'offline';
          throw err;
        }
      }
    }
    this.forget(id);
    this.emit();
    return 'ok';
  }

  /** Uploads pending changes of a note now. */
  async flush(id: string): Promise<void> {
    this.clearTimer(this.pushTimers, id);
    await this.inflight.get(id)?.promise;
    await this.push(id);
  }

  /** The page goes to the background (may be frozen or killed): save and upload now. */
  pageHidden(): void {
    for (const id of [...this.pushTimers.keys()]) void this.flush(id);
    for (const id of [...this.persistTimers.keys()]) {
      this.clearTimer(this.persistTimers, id);
      const n = this.notes.get(id);
      if (n) this.persistNow(n);
    }
  }

  /** The page is being closed: hand back the lock (with the last changes) via beacon. */
  pageUnload(): void {
    this.pageHidden();
    const l = this.lease;
    if (!l || !this.transport.beacon) return;
    const n = this.notes.get(l.id);
    this.transport.beacon(`notes/${l.id}/unlock`, {
      clientId: this.clientId,
      device: this.device(),
      ...(n?.dirty ? { title: n.title, content: n.content, baseRev: n.rev } : {}),
    });
  }

  /** Forgets all local data (logout). */
  async clear(): Promise<void> {
    for (const t of [...this.pushTimers.values(), ...this.persistTimers.values()]) clearTimeout(t);
    this.pushTimers.clear();
    this.persistTimers.clear();
    this.stopHeartbeat();
    this.setLease(null);
    this.editing = null;
    this.notes.clear();
    this.meta.clear();
    await this.storage.clear();
    this.emit();
  }

  // ---------------------------------------------------------------- locking

  private async acquire(id: string, force: boolean, silent: boolean): Promise<EditResult> {
    const n = this.notes.get(id);
    if (!n) return 'missing';
    if (n.rev === 0) return 'ok';
    if (!this.online) return 'offline';
    const t0 = this.clock();
    let res: LockResponse;
    try {
      res = await this.transport.request<LockResponse>('POST', `notes/${id}/lock`, {
        clientId: this.clientId,
        device: this.device(),
        force,
        knownRev: n.rev,
      });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'locked') {
        if (err.note) this.meta.set(id, err.note);
        if (this.editing === id) this.editing = null;
        this.checkLease(id);
        if (silent) this.notice({ kind: 'warn', message: `“${this.titleOf(id)}” is now being edited on ${err.note?.lock?.device ?? 'another device'}.` });
        this.emit();
        return 'locked';
      }
      if (err instanceof ApiError && err.status === 404) {
        this.remoteDeleted(id);
        this.emit();
        return 'missing';
      }
      if (this.handleRequestError(err)) return 'offline';
      throw err;
    }
    this.lockTtlMs = res.lockTtlMs;
    this.meta.set(id, res.note);
    if (res.content !== undefined) this.remoteNote(res.note, res.content);
    if (this.editing !== id) {
      // the user stopped editing while the request was running
      void this.transport.request('POST', `notes/${id}/unlock`, { clientId: this.clientId, device: this.device() }).catch(() => undefined);
      return 'ok';
    }
    this.setLease({ id, until: t0 + this.lockTtlMs - LEASE_MARGIN_MS });
    this.startHeartbeat();
    if (this.notes.get(id)?.dirty) this.schedulePush(id, 0);
    this.emit();
    return 'ok';
  }

  private setLease(lease: { id: string; until: number } | null): void {
    this.lease = lease;
    if (this.leaseTimer) clearTimeout(this.leaseTimer);
    this.leaseTimer = null;
    if (!lease) return;
    // the lock could not be renewed in time (offline): the note becomes read-only
    this.leaseTimer = setTimeout(() => {
      this.leaseTimer = null;
      if (this.lease !== lease) return;
      this.notice({ kind: 'warn', message: 'No connection to the server – the note is read-only until it is back.' });
      this.emit();
    }, Math.max(0, lease.until - this.clock()));
  }

  /** Reacts to the server's lock state of a note this tab may be editing. */
  private checkLease(id: string): void {
    if (this.lease?.id !== id) return;
    const lock = this.meta.get(id)?.lock;
    if (lock && lock.clientId === this.clientId) return;
    this.setLease(null);
    if (lock) {
      if (this.editing === id) this.editing = null;
      this.notice({ kind: 'warn', message: `${lock.device} took over editing “${this.titleOf(id)}”.` });
      if (this.notes.get(id)?.dirty) this.schedulePush(id, 0); // uploaded if they do not change anything
    } else if (this.editing === id && this.online) {
      void this.acquire(id, false, true); // lock expired (e.g. tab was frozen): get it back
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => this.beat(), LOCK_RENEW_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private beat(): void {
    const id = this.editing;
    if (!id || (this.notes.get(id)?.rev ?? 0) === 0) {
      if (!this.lease) this.stopHeartbeat();
      return;
    }
    if (this.clock() - this.lastInput > this.idleReleaseMs) {
      // hand the lock back; the next change takes it again
      void this.stopEditing(id);
      return;
    }
    if (this.online) void this.acquire(id, false, true);
  }

  // ---------------------------------------------------------------- upload

  private schedulePush(id: string, delay = this.pushDebounceMs): void {
    this.clearTimer(this.pushTimers, id);
    this.pushTimers.set(
      id,
      setTimeout(() => {
        this.pushTimers.delete(id);
        void this.push(id);
      }, delay),
    );
  }

  private push(id: string): Promise<void> {
    const running = this.inflight.get(id);
    if (running) {
      this.pushAgain.add(id);
      return running.promise;
    }
    const n = this.notes.get(id);
    if (!n || !n.dirty || !this.online) return Promise.resolve();
    if (n.rev === 0 && !hasText(n)) return Promise.resolve();
    const { title, content } = n;
    const promise = this.upload(n, title, content).finally(() => {
      this.inflight.delete(id);
      if (this.pushAgain.delete(id)) void this.push(id);
    });
    this.inflight.set(id, { title, content, promise });
    return promise;
  }

  private async upload(n: LocalNote, title: string, content: string): Promise<void> {
    const id = n.id;
    const t0 = this.clock();
    const keepLock = this.editing === id;
    let res: SaveResponse;
    try {
      res = await this.transport.request<SaveResponse>('PUT', `notes/${id}`, {
        clientId: this.clientId,
        device: this.device(),
        baseRev: n.rev,
        title,
        content,
        keepLock,
      });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'locked') {
        // someone else is editing: wait until they are done (lock event), then try again
        if (err.note) this.meta.set(id, err.note);
        this.checkLease(id);
        this.emit();
        return;
      }
      if (err instanceof ApiError && err.code === 'stale') {
        await this.refetch(id);
        return;
      }
      if (err instanceof ApiError && err.code === 'deleted') {
        this.meta.delete(id);
        this.remoteDeleted(id);
        this.emit();
        return;
      }
      if (this.handleRequestError(err)) return; // offline: uploaded on reconnect
      this.notice({ kind: 'error', message: `Saving “${this.titleOf(id)}” failed: ${(err as Error).message}` });
      return;
    }
    this.lockTtlMs = res.lockTtlMs;
    this.meta.set(id, res.note);
    const cur = this.notes.get(id);
    if (cur && res.note.rev >= cur.rev) {
      cur.rev = res.note.rev;
      cur.dirty = cur.content !== content || cur.title !== title;
      this.persistNow(cur);
      if (cur.dirty) this.schedulePush(id);
    }
    if (res.note.lock?.clientId === this.clientId && this.editing === id) {
      this.setLease({ id, until: t0 + this.lockTtlMs - LEASE_MARGIN_MS });
      this.startHeartbeat();
    } else {
      this.checkLease(id);
    }
    this.emit();
  }

  /** After a rejected upload: keep the local text as a separate note, take the server's version. */
  private async refetch(id: string): Promise<void> {
    let r: NoteWithContent;
    try {
      r = await this.transport.request<NoteWithContent>('GET', `notes/${id}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        this.meta.delete(id);
        this.remoteDeleted(id);
        this.emit();
        return;
      }
      if (this.handleRequestError(err)) return;
      throw err;
    }
    this.meta.set(id, r.note);
    this.remoteNote(r.note, r.content, true);
    this.checkLease(id);
    this.emit();
  }

  // ---------------------------------------------------------------- remote changes

  /** A note's title and content from the server. */
  private remoteNote(m: NoteMeta, content: string, force = false): void {
    const n = this.notes.get(m.id);
    if (!n) {
      const fresh: LocalNote = {
        id: m.id,
        title: m.title,
        content,
        rev: m.rev,
        dirty: false,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
      };
      this.notes.set(m.id, fresh);
      this.persistNow(fresh);
      return;
    }
    if (m.rev <= n.rev && !force) {
      this.adoptTitle(m);
      return;
    }
    const pushed = this.inflight.get(m.id);
    if (m.by === this.clientId && pushed && pushed.content === content && pushed.title === m.title) {
      // the echo of this tab's own upload, which may arrive before the upload's response
      n.rev = m.rev;
      n.dirty = n.content !== content || n.title !== m.title;
      this.persistNow(n);
      return;
    }
    if (n.dirty && (n.content !== content || n.title !== m.title) && (n.rev > 0 || hasText(n))) this.keepConflictedCopy(n, false);
    n.title = m.title;
    n.content = content;
    n.rev = m.rev;
    n.dirty = false;
    n.updatedAt = m.updatedAt;
    this.persistNow(n);
  }

  /** Same revision, unchanged here: the server's title (notes stored before titles were separate). */
  private adoptTitle(m: NoteMeta): void {
    const n = this.notes.get(m.id);
    if (!n || n.rev !== m.rev || n.dirty || n.title === m.title) return;
    n.title = m.title;
    this.persistNow(n);
  }

  private remoteDeleted(id: string): void {
    const n = this.notes.get(id);
    if (!n) return;
    if (n.dirty && hasText(n)) this.keepConflictedCopy(n, true);
    else if (this.openId === id) this.notice({ kind: 'info', message: `“${this.titleOf(id)}” was deleted on another device.` });
    this.forget(id);
  }

  private keepConflictedCopy(n: LocalNote, deleted: boolean): void {
    const title = this.titleOf(n.id);
    const id = this.create(n.content, conflictCopyTitle(this.view(n.id)?.label ?? n.title, this.device(), new Date()), deleted ? undefined : n.id);
    this.notice({
      kind: 'warn',
      message: `“${title}” was ${deleted ? 'deleted' : 'changed'} on another device before your changes reached the server. Your version was kept as a separate note.`,
      noteId: id,
      comparable: !deleted,
    });
  }

  private forget(id: string): void {
    this.clearTimer(this.pushTimers, id);
    this.clearTimer(this.persistTimers, id);
    this.notes.delete(id);
    this.derived.delete(id);
    if (this.lease?.id === id) this.setLease(null);
    if (this.editing === id) this.editing = null;
    void this.storage.delete(id).catch((err) => console.error('Deleting a note from local storage failed', err));
  }

  // ---------------------------------------------------------------- helpers

  /** Handles "offline" and "login required"; returns false for other errors. */
  private handleRequestError(err: unknown): boolean {
    if (!(err instanceof ApiError)) return false;
    if (err.status === 0) {
      this.disconnected();
      return true;
    }
    if (err.status === 401) {
      this.setAuthRequired();
      return true;
    }
    return false;
  }

  private titleOf(id: string): string {
    return this.view(id)?.label || 'Untitled';
  }

  private persistSoon(n: LocalNote): void {
    this.clearTimer(this.persistTimers, n.id);
    this.persistTimers.set(
      n.id,
      setTimeout(() => {
        this.persistTimers.delete(n.id);
        this.persistNow(n);
      }, PERSIST_DEBOUNCE_MS),
    );
  }

  private persistNow(n: LocalNote): void {
    this.clearTimer(this.persistTimers, n.id);
    if (!this.notes.has(n.id)) return;
    void this.storage.put({ ...n }).catch((err) => console.error('Saving a note locally failed', err));
  }

  private clearTimer(map: Map<string, ReturnType<typeof setTimeout>>, id: string): void {
    const t = map.get(id);
    if (t) clearTimeout(t);
    map.delete(id);
  }

  private async leave(id: string): Promise<void> {
    if (this.editing === id) await this.stopEditing(id);
    const n = this.notes.get(id);
    if (n && n.rev === 0 && !hasText(n) && this.openId !== id) {
      this.forget(id);
      this.emit();
    }
  }
}

function hasText(n: LocalNote): boolean {
  return n.title.trim() !== '' || n.content.trim() !== '';
}
