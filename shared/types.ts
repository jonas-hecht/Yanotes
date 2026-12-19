/**
 * Types shared by server and web client.
 *
 * Sync model (see README "How sync avoids conflicts"):
 * - Every note has a revision (`rev`) that the server increments on each write.
 * - A note that exists on the server may only be changed by the client holding its lock.
 * - A lock is a lease: it ends when the holder releases it or stops renewing it for LOCK_TTL_MS.
 * - Notes that were never uploaded (rev 0 on the client) only exist on one device and can always be edited.
 */

/** A lock is released automatically when its holder has not renewed it for this long. */
export const LOCK_TTL_MS = 60_000;
/** How often an editing client renews its lock. */
export const LOCK_RENEW_MS = 15_000;

export interface LockInfo {
  /** Random id of the browser tab (page load) holding the lock. */
  clientId: string;
  /** Human-readable name of the device, e.g. "Pixel · Chrome". */
  device: string;
  /** When the lock was acquired (server time, ms). */
  since: number;
}

export interface NoteMeta {
  id: string;
  rev: number;
  /** As entered; may be empty. */
  title: string;
  createdAt: number;
  updatedAt: number;
  /** clientId of the last writer, null for changes made directly to the file on the server. */
  by: string | null;
  lock: LockInfo | null;
}

export interface NoteWithContent {
  note: NoteMeta;
  content: string;
}

export interface SessionInfo {
  authenticated: boolean;
  version: string;
}

// ------------------------------------------------------------------ requests / responses

export interface SaveRequest {
  clientId: string;
  device: string;
  /** The revision title and content are based on; 0 creates the note. */
  baseRev: number;
  /** Missing (older clients): kept as it is, or for a new note taken from the first line. */
  title?: string;
  content: string;
  /** Acquire (or keep) the lock while saving – the client keeps editing. */
  keepLock?: boolean;
}

export interface SaveResponse {
  note: NoteMeta;
  lockTtlMs: number;
}

export interface LockRequest {
  clientId: string;
  device: string;
  /** Take the lock even if another client holds it. */
  force?: boolean;
  /** The revision the client has; the response only contains the content if the server has another one. */
  knownRev?: number;
}

export interface LockResponse {
  note: NoteMeta;
  content?: string;
  lockTtlMs: number;
}

export interface UnlockRequest {
  clientId: string;
  /** Optionally save first (used by navigator.sendBeacon when a page is closed). */
  title?: string;
  content?: string;
  baseRev?: number;
}

export type ErrorCode = 'locked' | 'stale' | 'deleted' | 'not_found' | 'auth' | 'invalid';

export interface ErrorBody {
  error: string;
  code?: ErrorCode;
  /** Current server state of the note for 'locked' and 'stale'. */
  note?: NoteMeta;
}

// ------------------------------------------------------------------ server-sent events

export type ServerEvent =
  | { type: 'hello'; notes: NoteMeta[]; lockTtlMs: number; version: string }
  | { type: 'note'; note: NoteMeta; content: string }
  | { type: 'deleted'; id: string }
  | { type: 'lock'; id: string; lock: LockInfo | null };
