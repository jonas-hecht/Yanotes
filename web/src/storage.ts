import { openDB, type IDBPDatabase } from 'idb';
import type { LocalNote, NoteStorage } from './sync.ts';

/** Notes are kept in IndexedDB, so they are available offline and survive closing the browser. */
class IdbStorage implements NoteStorage {
  private db: Promise<IDBPDatabase | null>;
  /** Fallback if IndexedDB is unavailable (e.g. some private modes): notes only live as long as the page. */
  private memory = new Map<string, LocalNote>();

  constructor() {
    this.db = openDB('yanotes', 1, {
      upgrade(db) {
        db.createObjectStore('notes', { keyPath: 'id' });
      },
    }).catch((err) => {
      console.warn('IndexedDB not available, notes are not stored on this device', err);
      return null;
    });
  }

  async loadAll(): Promise<LocalNote[]> {
    const db = await this.db;
    return db ? ((await db.getAll('notes')) as LocalNote[]) : [...this.memory.values()];
  }

  async put(n: LocalNote): Promise<void> {
    const db = await this.db;
    if (db) await db.put('notes', n);
    else this.memory.set(n.id, n);
  }

  async delete(id: string): Promise<void> {
    const db = await this.db;
    if (db) await db.delete('notes', id);
    else this.memory.delete(id);
  }

  async clear(): Promise<void> {
    const db = await this.db;
    if (db) await db.clear('notes');
    this.memory.clear();
  }
}

export const storage = new IdbStorage();
