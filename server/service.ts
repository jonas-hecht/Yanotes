import type {
  ErrorCode,
  LockResponse,
  NoteMeta,
  NoteWithContent,
  SaveRequest,
  SaveResponse,
  ServerEvent,
} from '../shared/types.ts';
import type { LockManager } from './locks.ts';
import type { Logger } from './log.ts';
import type { NoteRepo, RepoNote } from './repo.ts';
import { titleOf } from '../shared/notes.ts';

export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode | undefined;
  readonly note: NoteMeta | undefined;
  constructor(statusCode: number, message: string, code?: ErrorCode, note?: NoteMeta) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.note = note;
  }
}

type Listener = (e: ServerEvent) => void;

/**
 * The sync rules. A write is accepted only if
 *  1. no other client holds the note's lock, and
 *  2. it is based on the note's current revision.
 * Together with clients only editing synced notes while holding the lock, conflicting edits cannot
 * happen; a write that breaks a rule is rejected (the client then keeps its text as a separate note).
 */
export class NotesService {
  readonly repo: NoteRepo;
  readonly locks: LockManager;
  private readonly log: Logger;
  private listeners = new Set<Listener>();

  constructor(repo: NoteRepo, locks: LockManager, log: Logger) {
    this.repo = repo;
    this.locks = locks;
    this.log = log;
  }

  onEvent(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit(e: ServerEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        this.log.error('Event listener failed', err);
      }
    }
  }

  meta(n: RepoNote): NoteMeta {
    return {
      id: n.id,
      rev: n.rev,
      title: n.title,
      createdAt: n.createdAt,
      updatedAt: n.updatedAt,
      by: n.by,
      lock: this.locks.get(n.id),
    };
  }

  list(): NoteMeta[] {
    return this.repo.list().map((n) => this.meta(n));
  }

  get(id: string): NoteWithContent {
    const n = this.mustGet(id);
    return { note: this.meta(n), content: this.repo.read(id) };
  }

  save(id: string, req: SaveRequest): SaveResponse {
    const existing = this.repo.get(id);
    if (!existing) {
      if (req.baseRev > 0) throw new HttpError(410, 'The note was deleted on the server', 'deleted');
      const n = this.repo.create(id, req.title ?? titleOf(req.content), req.content, req.clientId);
      if (req.keepLock) this.locks.acquire(id, req.clientId, req.device);
      this.log.info(`Created ${n.file} from ${req.device}`);
      this.emitNote(n, req.content);
      return { note: this.meta(n), lockTtlMs: this.locks.ttlMs };
    }

    const title = req.title ?? existing.title;
    // A retried request whose response got lost, or two tabs uploading the same text: nothing to do.
    if (existing.title === title && this.repo.read(id) === req.content) {
      if (req.keepLock) this.acquire(id, req.clientId, req.device, false);
      return { note: this.meta(existing), lockTtlMs: this.locks.ttlMs };
    }

    const lock = this.locks.get(id);
    if (lock && lock.clientId !== req.clientId) {
      throw new HttpError(409, `The note is being edited on ${lock.device}`, 'locked', this.meta(existing));
    }
    if (req.baseRev !== existing.rev) {
      throw new HttpError(409, 'The note was changed in the meantime', 'stale', this.meta(existing));
    }
    const n = this.repo.update(id, title, req.content, req.clientId);
    if (lock || req.keepLock) {
      this.acquire(id, req.clientId, req.device, false);
    } else {
      this.syncFileName(id);
    }
    this.emitNote(n, req.content);
    return { note: this.meta(n), lockTtlMs: this.locks.ttlMs };
  }

  remove(id: string, clientId: string, baseRev: number): void {
    const n = this.mustGet(id);
    const lock = this.locks.get(id);
    if (lock && lock.clientId !== clientId) {
      throw new HttpError(409, `The note is being edited on ${lock.device}`, 'locked', this.meta(n));
    }
    if (baseRev !== n.rev) throw new HttpError(409, 'The note was changed in the meantime', 'stale', this.meta(n));
    this.repo.trash(id);
    this.locks.release(id);
    this.log.info(`Deleted ${n.file} (moved to trash)`);
    this.emit({ type: 'deleted', id });
  }

  lock(id: string, clientId: string, device: string, force: boolean, knownRev?: number): LockResponse {
    const n = this.mustGet(id);
    const prev = this.locks.get(id);
    const acquired = this.acquire(id, clientId, device, force);
    if (!acquired.ok) throw new HttpError(409, `The note is being edited on ${acquired.lock.device}`, 'locked', this.meta(n));
    if (force && prev && prev.clientId !== clientId) this.log.info(`${device} took over editing ${n.file} from ${prev.device}`);
    const res: LockResponse = { note: this.meta(n), lockTtlMs: this.locks.ttlMs };
    if (knownRev !== n.rev) res.content = this.repo.read(id);
    return res;
  }

  unlock(id: string, clientId: string): void {
    if (!this.repo.get(id)) return;
    if (this.locks.release(id, clientId)) {
      this.emit({ type: 'lock', id, lock: null });
      this.syncFileName(id);
    }
  }

  /** Periodic housekeeping: expired locks, changes made directly to the files. */
  tick(scanFiles: boolean): void {
    for (const id of this.locks.expire()) {
      if (!this.repo.get(id)) continue;
      this.log.info(`Lock of ${this.repo.get(id)!.file} expired`);
      this.emit({ type: 'lock', id, lock: null });
      this.syncFileName(id);
    }
    if (scanFiles) this.applyScan(this.repo.scan());
  }

  applyScan(r: { changed: string[]; removed: string[] }): void {
    for (const id of r.removed) {
      this.locks.release(id);
      this.log.info(`Note file of ${id} was removed externally`);
      this.emit({ type: 'deleted', id });
    }
    for (const id of r.changed) {
      const n = this.repo.get(id);
      if (!n) continue;
      this.log.info(`Picked up external change of ${n.file}`);
      this.emitNote(n, this.repo.read(id));
    }
  }

  // ---------------------------------------------------------------- internals

  private acquire(id: string, clientId: string, device: string, force: boolean) {
    const res = this.locks.acquire(id, clientId, device, force);
    if (res.ok && res.changed) this.emit({ type: 'lock', id, lock: res.lock });
    return res;
  }

  private syncFileName(id: string): void {
    try {
      this.repo.syncFileName(id);
    } catch (err) {
      this.log.warn(`Could not rename the file of ${id}`, err);
    }
  }

  private emitNote(n: RepoNote, content: string): void {
    this.emit({ type: 'note', note: this.meta(n), content });
  }

  private mustGet(id: string): RepoNote {
    const n = this.repo.get(id);
    if (!n) throw new HttpError(404, 'Note not found', 'not_found');
    return n;
  }
}
