import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCK_TTL_MS } from '../shared/types.ts';
import { settle, setup, TestClient, type Env } from './helpers.ts';

let env: Env;
let a: TestClient;
let b: TestClient;

beforeEach(async () => {
  env = await setup();
  a = new TestClient(env, 'PC');
  b = new TestClient(env, 'Phone');
});
afterEach(async () => {
  a.disconnect();
  b.disconnect();
  await env.close();
});

/** A creates a note and finishes editing it; both clients are online. */
async function sharedNote(text = '# Shopping\n- milk'): Promise<string> {
  await a.connect();
  await b.connect();
  const id = a.engine.create();
  a.engine.open(id);
  a.engine.edit(id, text);
  await settle();
  a.engine.open(null);
  await settle();
  expect(b.content(id)).toBe(text);
  return id;
}

describe('offline-first notes', () => {
  it('a note created offline is editable and uploaded once the server is reachable', async () => {
    const id = a.engine.create();
    a.engine.open(id);
    expect(a.engine.canEdit(id)).toBe(true);
    expect(a.engine.edit(id, '# Idea\nwritten on the train')).toBe(true);
    expect(a.engine.state(id)).toBe('local');

    await a.connect();
    await b.connect();
    expect(env.repo.get(id)?.rev).toBe(1);
    expect(b.content(id)).toBe('# Idea\nwritten on the train');
    // the creator keeps editing seamlessly: it got the lock with the upload
    expect(a.engine.state(id)).toBe('editing');
    expect(b.engine.state(id)).toBe('locked');
    expect(a.engine.edit(id, '# Idea\nwritten on the train, refined')).toBe(true);
    await settle();
    expect(b.content(id)).toBe('# Idea\nwritten on the train, refined');
  });

  it('empty new notes are not uploaded and disappear when left', async () => {
    await a.connect();
    const id = a.engine.create();
    a.engine.open(id);
    await settle();
    expect(env.repo.get(id)).toBeUndefined();
    a.engine.open(null);
    await settle();
    expect(a.engine.has(id)).toBe(false);
  });

  it('synced notes cannot be edited offline, local ones can', async () => {
    const id = await sharedNote();
    b.disconnect();
    expect(b.engine.canEdit(id)).toBe(false);
    expect(await b.engine.startEditing(id)).toBe('offline');
    expect(b.engine.edit(id, 'changed offline')).toBe(false);
    expect(b.content(id)).toBe('# Shopping\n- milk');
    const local = b.engine.create('# Offline note');
    expect(b.engine.canEdit(local)).toBe(true);
  });
});

describe('locks', () => {
  it('typing takes the lock; others see the changes live and cannot edit meanwhile', async () => {
    const id = await sharedNote();
    expect(a.engine.state(id)).toBe('synced');
    expect(a.engine.canEdit(id)).toBe(true);
    expect(b.engine.canEdit(id)).toBe(true);

    expect(a.engine.edit(id, '# Shopping\n- milk\n- eggs')).toBe(true);
    await settle();
    expect(a.engine.state(id)).toBe('editing');
    expect(env.locks.get(id)?.device).toBe('PC');
    expect(b.engine.state(id)).toBe('locked');
    expect(b.engine.view(id)?.lock?.device).toBe('PC');
    expect(b.engine.canEdit(id)).toBe(false);
    expect(b.engine.edit(id, 'nope')).toBe(false);
    expect(await b.engine.startEditing(id)).toBe('locked');
    expect(b.content(id)).toBe('# Shopping\n- milk\n- eggs');

    expect(a.engine.rename(id, 'Groceries')).toBe(true);
    await settle();
    expect(b.engine.view(id)?.title).toBe('Groceries');
    expect(env.repo.get(id)?.title).toBe('Groceries');

    await a.engine.stopEditing(id);
    await settle();
    expect(b.engine.state(id)).toBe('synced');
    expect(b.engine.edit(id, '# Shopping\n- milk\n- eggs\n- bread')).toBe(true);
    await settle();
    expect(a.content(id)).toBe('# Shopping\n- milk\n- eggs\n- bread');
    expect(env.repo.read(id)).toBe('# Shopping\n- milk\n- eggs\n- bread');
  });

  it('a lock is released automatically when its holder disappears', async () => {
    const id = await sharedNote();
    await a.engine.startEditing(id);
    a.disconnect(); // e.g. the laptop lid was closed
    env.clock.advance(LOCK_TTL_MS + 1);
    env.service.tick(false);
    await settle();
    expect(a.engine.canEdit(id)).toBe(false); // A's lease ran out as well
    expect(b.engine.state(id)).toBe('synced');
    expect(await b.engine.startEditing(id)).toBe('ok');
  });

  it('the holder stops editing a little before the server would drop the lock', async () => {
    const id = await sharedNote();
    await a.engine.startEditing(id);
    a.disconnect();
    env.clock.advance(LOCK_TTL_MS - 10_000);
    expect(a.engine.canEdit(id)).toBe(true); // short network hiccups do not interrupt typing
    env.clock.advance(6_000);
    expect(a.engine.canEdit(id)).toBe(false);
    expect(env.locks.get(id)?.device).toBe('PC'); // still held on the server: nobody else can edit yet
  });

  it('re-acquires the lock after a reconnect and uploads what was typed meanwhile', async () => {
    const id = await sharedNote();
    await a.engine.startEditing(id);
    a.disconnect();
    a.engine.edit(id, '# Shopping\n- milk\n- typed while offline');
    env.clock.advance(LOCK_TTL_MS + 1);
    env.service.tick(false);
    await a.connect();
    await settle();
    expect(env.repo.read(id)).toBe('# Shopping\n- milk\n- typed while offline');
    expect(a.engine.state(id)).toBe('editing');
    expect(a.notices.filter((n) => n.kind === 'warn' && n.noteId)).toHaveLength(0);
  });

  it('hands the lock back after a minute without input, and takes it again with the next change', async () => {
    const id = await sharedNote();
    a.engine.edit(id, '# Shopping\n- milk\n- eggs');
    await settle();
    const beat = () => (a.engine as unknown as { beat(): void }).beat();
    env.clock.advance(30_000);
    beat(); // renews the lock
    await settle();
    expect(a.engine.state(id)).toBe('editing');
    env.clock.advance(30_001);
    beat();
    await settle();
    expect(a.engine.state(id)).toBe('synced');
    expect(env.locks.get(id)).toBeNull();
    expect(b.engine.canEdit(id)).toBe(true);
    expect(env.repo.read(id)).toBe('# Shopping\n- milk\n- eggs');

    a.engine.edit(id, '# Shopping\n- milk\n- eggs\n- tea');
    await settle();
    expect(env.locks.get(id)?.device).toBe('PC');
    expect(env.repo.read(id)).toBe('# Shopping\n- milk\n- eggs\n- tea');
  });

  it('two devices starting to type at the same moment: one gets the lock, the other keeps its text', async () => {
    const id = await sharedNote();
    // both still think nobody is editing
    a.engine.edit(id, '# Shopping\n- milk\n- from PC');
    b.engine.edit(id, '# Shopping\n- milk\n- from phone');
    await settle();
    expect(env.locks.get(id)?.device).toBe('PC');
    expect(env.repo.read(id)).toBe('# Shopping\n- milk\n- from PC');
    expect(b.engine.canEdit(id)).toBe(false);
    expect(b.content(id)).toBe('# Shopping\n- milk\n- from PC');
    const copy = b.engine.list().find((n) => n.id !== id)!;
    expect(copy.content).toBe('# Shopping\n- milk\n- from phone');
    expect(copy.title).toMatch(/^Shopping \(conflicted copy, Phone, /);
    expect(b.notices.some((n) => n.noteId === copy.id)).toBe(true);
  });

  it('a taken-over lock makes the editor read-only', async () => {
    const id = await sharedNote();
    await a.engine.startEditing(id);
    expect(await b.engine.startEditing(id, true)).toBe('ok');
    await settle();
    expect(a.engine.canEdit(id)).toBe(false);
    expect(a.notices.some((n) => n.message.includes('Phone took over'))).toBe(true);
  });

  it('gets the lock back after a server restart lost it', async () => {
    const id = await sharedNote();
    await a.engine.startEditing(id);
    env.locks.release(id); // locks live in memory only
    (a.engine as unknown as { beat(): void }).beat();
    await settle();
    expect(env.locks.get(id)?.device).toBe('PC');
    expect(a.engine.edit(id, '# Shopping\n- after restart')).toBe(true);
    await settle();
    expect(env.repo.read(id)).toBe('# Shopping\n- after restart');
  });
});

describe('changes that could not be uploaded in time', () => {
  it('are uploaded later when nobody else changed the note', async () => {
    const id = await sharedNote();
    await a.engine.startEditing(id);
    a.disconnect();
    a.engine.edit(id, '# Shopping\n- stranded');
    await a.engine.stopEditing(id); // could not reach the server
    env.clock.advance(LOCK_TTL_MS + 1);
    env.service.tick(false);
    await a.connect();
    expect(env.repo.read(id)).toBe('# Shopping\n- stranded');
    expect(a.engine.list()).toHaveLength(1);
  });

  it('wait while another device holds the lock and go through if it changed nothing', async () => {
    const id = await sharedNote();
    await a.engine.startEditing(id);
    a.disconnect();
    a.engine.edit(id, '# Shopping\n- stranded');
    env.clock.advance(LOCK_TTL_MS + 1);
    env.service.tick(false);
    expect(await b.engine.startEditing(id)).toBe('ok');
    await a.connect();
    expect(env.repo.read(id)).toBe('# Shopping\n- milk'); // waiting
    expect(a.engine.view(id)?.dirty).toBe(true);
    await b.engine.stopEditing(id);
    await settle();
    expect(env.repo.read(id)).toBe('# Shopping\n- stranded');
    expect(b.content(id)).toBe('# Shopping\n- stranded');
  });

  it('are kept as a separate note when the note was changed elsewhere – nothing is lost', async () => {
    const id = await sharedNote();
    await a.engine.startEditing(id);
    a.disconnect();
    a.engine.edit(id, '# Shopping\n- milk\n- from PC');
    env.clock.advance(LOCK_TTL_MS + 1);
    env.service.tick(false);
    await b.engine.startEditing(id);
    b.engine.edit(id, '# Shopping\n- milk\n- from phone');
    await b.engine.stopEditing(id);

    await a.connect();
    await settle();
    expect(a.content(id)).toBe('# Shopping\n- milk\n- from phone');
    const copy = a.engine.list().find((n) => n.id !== id)!;
    expect(copy.content).toBe('# Shopping\n- milk\n- from PC');
    expect(copy.title).toMatch(/^Shopping \(conflicted copy, PC, .*\)$/);
    expect(a.notices.some((n) => n.noteId === copy.id && n.comparable)).toBe(true);
    expect(copy.conflictOf).toBe(id);
    // the copy is a normal note, uploaded like any other
    expect(env.repo.read(copy.id)).toBe(copy.content);
    await settle();
    expect(b.content(copy.id)).toBe(copy.content);
    expect(a.storage.data.get(copy.id)?.conflictOf).toBe(id); // still comparable after a reload
    expect(await a.engine.remove(id)).toBe('ok');
    expect(a.engine.view(copy.id)?.conflictOf).toBeNull();
  });

  it('are kept as a separate note when the note was deleted elsewhere', async () => {
    const id = await sharedNote();
    await a.engine.startEditing(id);
    a.disconnect();
    a.engine.edit(id, '# Shopping\n- unsaved');
    env.clock.advance(LOCK_TTL_MS + 1);
    env.service.tick(false);
    expect(await b.engine.remove(id)).toBe('ok');
    await a.connect();
    expect(a.engine.has(id)).toBe(false);
    const [copy] = a.engine.list();
    expect(copy.content).toContain('- unsaved');
    expect(copy.title).toContain('conflicted copy');
    expect(copy.conflictOf).toBeNull();
    expect(a.notices.find((n) => n.noteId === copy.id)?.comparable).toBe(false);
  });
});

describe('deleting', () => {
  it('is refused while another device edits, and propagates otherwise', async () => {
    const id = await sharedNote();
    await a.engine.startEditing(id);
    expect(await b.engine.remove(id)).toBe('locked');
    await a.engine.stopEditing(id);
    await settle();
    expect(await b.engine.remove(id)).toBe('ok');
    await settle();
    expect(a.engine.has(id)).toBe(false);
    expect(env.repo.get(id)).toBeUndefined();
  });

  it('of synced notes needs the server, local notes can be deleted offline', async () => {
    const id = await sharedNote();
    b.disconnect();
    expect(await b.engine.remove(id)).toBe('offline');
    const local = b.engine.create('# draft');
    expect(await b.engine.remove(local)).toBe('ok');
    expect(b.engine.has(local)).toBe(false);
  });
});

describe('persistence', () => {
  it('a reloaded page uploads changes saved locally before it was closed', async () => {
    const id = await sharedNote();
    await a.engine.startEditing(id);
    a.disconnect();
    a.engine.edit(id, '# Shopping\n- before reload');
    a.engine.pageHidden();
    await settle();
    // new page load: new client id, same local storage
    const a2 = new TestClient(env, 'PC', a.storage);
    env.clock.advance(LOCK_TTL_MS + 1);
    env.service.tick(false);
    await a2.connect();
    expect(env.repo.read(id)).toBe('# Shopping\n- before reload');
    a2.disconnect();
  });
});
