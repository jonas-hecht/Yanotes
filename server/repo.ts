import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileBaseName, titleOf } from '../shared/notes.ts';

/**
 * The notes are plain markdown files in `<dataDir>/notes`: the file name is the note's title, the file
 * content its text. Everything else (stable ids, revisions, timestamps, the exact title – file names
 * cannot contain every character) lives in `<dataDir>/state.json`. Files can also be added, changed,
 * renamed or deleted directly on disk: `scan()` picks that up (renaming a file renames the note).
 *
 * All file operations are synchronous: notes are small, and it rules out interleaving writes.
 */

export interface RepoNote {
  id: string;
  /** File name inside the notes directory. */
  file: string;
  rev: number;
  /** As entered; may be empty (the file is then named after the first line of the text). */
  title: string;
  createdAt: number;
  updatedAt: number;
  /** clientId of the last writer; null for external changes. */
  by: string | null;
  hash: string;
  size: number;
  mtimeMs: number;
}

interface StateFile {
  /** 1: titles were the first line of the text; 2: separate titles */
  version: 1 | 2;
  secret: string;
  notes: RepoNote[];
}

export interface ScanResult {
  /** Ids of notes that were added, renamed or whose content changed. */
  changed: string[];
  /** Ids of notes whose file disappeared. */
  removed: string[];
}

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');

export class NoteRepo {
  readonly notesDir: string;
  readonly trashDir: string;
  private readonly statePath: string;
  private readonly now: () => number;
  private notes = new Map<string, RepoNote>();
  /** Random per-installation secret (used for session tokens). */
  secret = '';

  constructor(dataDir: string, now: () => number = Date.now) {
    this.notesDir = join(dataDir, 'notes');
    this.trashDir = join(dataDir, 'trash');
    this.statePath = join(dataDir, 'state.json');
    this.now = now;
  }

  /** Loads state.json and scans the notes directory. */
  open(): ScanResult {
    fs.mkdirSync(this.notesDir, { recursive: true });
    fs.mkdirSync(this.trashDir, { recursive: true });
    if (fs.existsSync(this.statePath)) {
      const state = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as StateFile;
      this.secret = state.secret;
      // notes from before titles were separate keep showing their first line (no title)
      for (const n of state.notes) this.notes.set(n.id, state.version === 1 ? { ...n, title: '' } : n);
      if (state.version === 1) this.persist();
    }
    if (!this.secret) {
      this.secret = randomBytes(32).toString('base64url');
      this.persist();
    }
    return this.scan();
  }

  list(): RepoNote[] {
    return [...this.notes.values()];
  }

  get(id: string): RepoNote | undefined {
    return this.notes.get(id);
  }

  read(id: string): string {
    const n = this.mustGet(id);
    return fs.readFileSync(join(this.notesDir, n.file), 'utf8');
  }

  create(id: string, title: string, content: string, by: string | null): RepoNote {
    if (this.notes.has(id)) throw new Error(`Note ${id} exists`);
    const file = this.uniqueFileName(baseNameFor(title, content), null);
    const now = this.now();
    const n: RepoNote = { id, file, rev: 1, title, createdAt: now, updatedAt: now, by, hash: '', size: 0, mtimeMs: 0 };
    this.writeContent(n, content);
    this.notes.set(id, n);
    this.persist();
    return n;
  }

  update(id: string, title: string, content: string, by: string | null): RepoNote {
    const n = this.mustGet(id);
    n.rev += 1;
    n.title = title;
    n.updatedAt = this.now();
    n.by = by;
    this.writeContent(n, content);
    this.persist();
    return n;
  }

  /** Moves the file to the trash directory and forgets the note. */
  trash(id: string): void {
    const n = this.mustGet(id);
    const src = join(this.notesDir, n.file);
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    if (fs.existsSync(src)) fs.renameSync(src, join(this.trashDir, `${stamp} ${n.file}`));
    this.notes.delete(id);
    this.persist();
  }

  /**
   * Renames the file when the title changed. Done when editing ends rather than on every save, so tools
   * watching the directory do not see a rename per keystroke.
   */
  syncFileName(id: string): boolean {
    const n = this.notes.get(id);
    if (!n) return false;
    const base = n.title.trim() ? fileBaseName(n.title) : baseNameFor('', this.read(id));
    if (n.file === `${base}.md` || n.file.match(new RegExp(`^${escapeRe(base)} \\d+\\.md$`))) return false;
    const file = this.uniqueFileName(base, n.id);
    fs.renameSync(join(this.notesDir, n.file), join(this.notesDir, file));
    n.file = file;
    this.persist();
    return true;
  }

  /** Detects files added, changed, renamed or deleted outside of Yanotes. */
  scan(): ScanResult {
    const result: ScanResult = { changed: [], removed: [] };
    const files = new Map<string, fs.Stats>();
    for (const name of fs.readdirSync(this.notesDir)) {
      if (!name.toLowerCase().endsWith('.md') || name.startsWith('.')) continue;
      try {
        const st = fs.statSync(join(this.notesDir, name));
        if (st.isFile()) files.set(name, st);
      } catch {
        // vanished meanwhile
      }
    }
    const byFile = new Map([...this.notes.values()].map((n) => [n.file, n]));
    let dirty = false;

    // known files: content changed?
    for (const [name, st] of files) {
      const n = byFile.get(name);
      if (!n || (n.mtimeMs === st.mtimeMs && n.size === st.size)) continue;
      const content = fs.readFileSync(join(this.notesDir, name), 'utf8');
      const hash = sha1(content);
      if (hash !== n.hash) {
        n.rev += 1;
        n.hash = hash;
        n.updatedAt = this.now();
        n.by = null;
        result.changed.push(n.id);
      }
      n.mtimeMs = st.mtimeMs;
      n.size = st.size;
      dirty = true;
    }

    // notes whose file is gone: renamed (same content in a new file) or deleted
    const missing = [...this.notes.values()].filter((n) => !files.has(n.file));
    const newFiles = [...files.keys()].filter((f) => !byFile.has(f));
    const newContent = new Map(newFiles.map((f) => [f, fs.readFileSync(join(this.notesDir, f), 'utf8')]));
    for (const n of missing) {
      const renamedTo = newFiles.find((f) => newContent.has(f) && sha1(newContent.get(f)!) === n.hash);
      if (renamedTo) {
        const st = files.get(renamedTo)!;
        n.file = renamedTo;
        n.mtimeMs = st.mtimeMs;
        n.size = st.size;
        newContent.delete(renamedTo);
        const title = titleFromFile(renamedTo);
        if (title !== fileBaseName(n.title)) {
          // renamed by hand: that is the new title
          n.title = title;
          n.rev += 1;
          n.updatedAt = this.now();
          n.by = null;
          result.changed.push(n.id);
        }
      } else {
        this.notes.delete(n.id);
        result.removed.push(n.id);
      }
      dirty = true;
    }

    // new files
    for (const [name, content] of newContent) {
      const st = files.get(name)!;
      const now = this.now();
      const n: RepoNote = {
        id: randomUUID(),
        file: name,
        rev: 1,
        title: titleFromFile(name),
        createdAt: Math.round(st.birthtimeMs || st.mtimeMs) || now,
        updatedAt: Math.round(st.mtimeMs) || now,
        by: null,
        hash: sha1(content),
        size: st.size,
        mtimeMs: st.mtimeMs,
      };
      this.notes.set(n.id, n);
      result.changed.push(n.id);
      dirty = true;
    }

    if (dirty) this.persist();
    return result;
  }

  // ---------------------------------------------------------------- internals

  private mustGet(id: string): RepoNote {
    const n = this.notes.get(id);
    if (!n) throw new Error(`Note ${id} not found`);
    return n;
  }

  private writeContent(n: RepoNote, content: string): void {
    const path = join(this.notesDir, n.file);
    atomicWrite(path, content);
    const st = fs.statSync(path);
    n.hash = sha1(content);
    n.size = st.size;
    n.mtimeMs = st.mtimeMs;
  }

  /** "<base>.md", or "<base> 2.md", "<base> 3.md", … if taken by another note or file. */
  private uniqueFileName(base: string, ownId: string | null): string {
    const taken = (f: string) => {
      const owner = [...this.notes.values()].find((n) => n.file.toLowerCase() === f.toLowerCase());
      if (owner) return owner.id !== ownId;
      return fs.existsSync(join(this.notesDir, f));
    };
    let f = `${base}.md`;
    for (let i = 2; taken(f); i++) f = `${base} ${i}.md`;
    return f;
  }

  private persist(): void {
    const state: StateFile = { version: 2, secret: this.secret, notes: [...this.notes.values()] };
    atomicWrite(this.statePath, JSON.stringify(state, null, 1));
  }
}

/** File name (without .md) for a note: its title, or the first line of the text if it has none. */
function baseNameFor(title: string, content: string): string {
  return fileBaseName(title.trim() || titleOf(content));
}

function titleFromFile(file: string): string {
  return file.replace(/\.md$/i, '');
}

function atomicWrite(path: string, content: string): void {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, path);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
