import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCK_TTL_MS, type ServerEvent } from '../shared/types.ts';
import { setup, type Env } from './helpers.ts';

let env: Env;
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  await env.close();
});

const ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const C1 = { clientId: 'client-one', device: 'PC' };
const C2 = { clientId: 'client-two', device: 'Phone' };

async function api(method: string, url: string, payload?: object, cookie: string | null = env.cookie) {
  const res = await env.server.inject({
    method: method as 'GET',
    url,
    payload,
    headers: cookie ? { cookie } : {},
  });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

describe('auth', () => {
  it('requires the password for every API call', async () => {
    expect((await api('GET', '/api/notes', undefined, null)).status).toBe(401);
    expect((await api('GET', '/api/events', undefined, null)).status).toBe(401);
    expect((await api('GET', '/api/notes', undefined, 'yanotes_session=forged')).status).toBe(401);
    expect((await api('GET', '/api/health', undefined, null)).status).toBe(200);
    expect((await api('GET', '/api/session', undefined, null)).body.authenticated).toBe(false);
    expect((await api('GET', '/api/notes')).status).toBe(200);
  });

  it('rejects a wrong password', async () => {
    const res = await api('POST', '/api/login', { password: 'wrong' }, null);
    expect(res.status).toBe(401);
  });
});

describe('notes API', () => {
  it('creates, updates and reads notes as markdown files', async () => {
    const created = await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, content: '# Hello World\ntext' });
    expect(created.status).toBe(200);
    expect(created.body.note).toMatchObject({ id: ID, rev: 1, title: 'Hello World', lock: null });
    expect(readFileSync(join(env.dir, 'notes', 'Hello World.md'), 'utf8')).toBe('# Hello World\ntext');

    const updated = await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 1, content: '# Hello World\nmore' });
    expect(updated.body.note.rev).toBe(2);
    const read = await api('GET', `/api/notes/${ID}`);
    expect(read.body).toMatchObject({ content: '# Hello World\nmore', note: { rev: 2 } });
  });

  it('rejects writes based on an old revision', async () => {
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, content: 'v1' });
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 1, content: 'v2' });
    const res = await api('PUT', `/api/notes/${ID}`, { ...C2, baseRev: 1, content: 'v2 from elsewhere' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'stale', note: { rev: 2 } });
  });

  it('accepts a repeated write of the same content (lost response) without a new revision', async () => {
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, content: 'v1' });
    const again = await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, content: 'v1' });
    expect(again.status).toBe(200);
    expect(again.body.note.rev).toBe(1);
  });

  it('rejects writes and deletes while another client holds the lock', async () => {
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, content: 'v1' });
    expect((await api('POST', `/api/notes/${ID}/lock`, C1)).status).toBe(200);
    const locked = await api('POST', `/api/notes/${ID}/lock`, C2);
    expect(locked.status).toBe(409);
    expect(locked.body).toMatchObject({ code: 'locked', note: { lock: { device: 'PC' } } });
    expect((await api('PUT', `/api/notes/${ID}`, { ...C2, baseRev: 1, content: 'x' })).body.code).toBe('locked');
    expect((await api('DELETE', `/api/notes/${ID}?clientId=${C2.clientId}&baseRev=1`)).body.code).toBe('locked');
    // the holder can write
    expect((await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 1, content: 'v2' })).status).toBe(200);
  });

  it('only returns the content on lock when the client has an older revision', async () => {
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, content: 'v1' });
    expect((await api('POST', `/api/notes/${ID}/lock`, { ...C1, knownRev: 1 })).body.content).toBeUndefined();
    expect((await api('POST', `/api/notes/${ID}/lock`, { ...C1, knownRev: 0 })).body.content).toBe('v1');
  });

  it('expires locks without renewal and tells the clients', async () => {
    const events: ServerEvent[] = [];
    env.service.onEvent((e) => events.push(e));
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, content: 'v1', keepLock: true });
    expect(env.locks.get(ID)?.clientId).toBe(C1.clientId);
    env.clock.advance(LOCK_TTL_MS - 1);
    env.service.tick(false);
    expect(env.locks.get(ID)).not.toBeNull();
    env.clock.advance(2);
    env.service.tick(false);
    expect(env.locks.get(ID)).toBeNull();
    expect(events.at(-1)).toEqual({ type: 'lock', id: ID, lock: null });
  });

  it('saves and unlocks in one request (page close beacon)', async () => {
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, content: 'v1', keepLock: true });
    const res = await env.server.inject({
      method: 'POST',
      url: `/api/notes/${ID}/unlock`,
      headers: { cookie: env.cookie, 'content-type': 'text/plain' },
      payload: JSON.stringify({ ...C1, content: 'v2', baseRev: 1 }),
    });
    expect(res.statusCode).toBe(200);
    expect(env.repo.read(ID)).toBe('v2');
    expect(env.locks.get(ID)).toBeNull();
  });

  it('moves deleted notes to the trash', async () => {
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, content: '# Gone' });
    expect((await api('DELETE', `/api/notes/${ID}?clientId=${C1.clientId}&baseRev=1`)).status).toBe(204);
    expect(existsSync(join(env.dir, 'notes', 'Gone.md'))).toBe(false);
    expect(readdirSync(join(env.dir, 'trash'))[0]).toMatch(/ Gone\.md$/);
    expect((await api('GET', `/api/notes/${ID}`)).status).toBe(404);
  });
});

describe('markdown files', () => {
  it('names files after the title, unique, and renames them when editing ends', async () => {
    const id2 = 'aaaaaaaa-0000-4000-8000-000000000002';
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, title: 'Todo: A/B?', content: 'text' });
    await api('PUT', `/api/notes/${id2}`, { ...C1, baseRev: 0, title: 'Todo: A/B?', content: 'text' });
    expect(readdirSync(join(env.dir, 'notes')).sort()).toEqual(['Todo A B 2.md', 'Todo A B.md']);
    expect(env.repo.get(ID)?.title).toBe('Todo: A/B?'); // exactly as entered

    await api('POST', `/api/notes/${ID}/lock`, C1);
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 1, title: 'Groceries', content: 'text' });
    expect(env.repo.get(ID)).toMatchObject({ rev: 2, title: 'Groceries', file: 'Todo A B.md' }); // not renamed while editing
    expect(env.repo.read(ID)).toBe('text');
    await api('POST', `/api/notes/${ID}/unlock`, C1);
    expect(env.repo.get(ID)?.file).toBe('Groceries.md');
  });

  it('names a note without title after its first line', async () => {
    const res = await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, title: '', content: '# Plan\nbody' });
    expect(res.body.note.title).toBe('');
    expect(env.repo.get(ID)?.file).toBe('Plan.md');
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 1, title: '', content: '# Other plan\nbody' });
    expect(env.repo.get(ID)?.file).toBe('Other plan.md');
  });

  it('a file renamed on disk renames the note', async () => {
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, title: 'Before', content: 'body' });
    renameSync(join(env.dir, 'notes', 'Before.md'), join(env.dir, 'notes', 'After.md'));
    env.service.tick(true);
    expect(env.repo.get(ID)).toMatchObject({ rev: 2, title: 'After', file: 'After.md' });
  });

  it('picks up files added, changed, renamed and deleted directly on disk', async () => {
    const events: ServerEvent[] = [];
    env.service.onEvent((e) => events.push(e));
    const dir = join(env.dir, 'notes');
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, content: '# Mine' });

    writeFileSync(join(dir, 'Added.md'), '# Added\nby hand');
    env.service.tick(true);
    const added = env.repo.list().find((n) => n.file === 'Added.md')!;
    expect(added).toMatchObject({ rev: 1, title: 'Added' });
    expect(events.some((e) => e.type === 'note' && e.note.id === added.id)).toBe(true);

    env.clock.advance(1000);
    writeFileSync(join(dir, 'Mine.md'), '# Mine\nedited in vim', { flag: 'w' });
    env.service.tick(true);
    expect(env.repo.get(ID)).toMatchObject({ rev: 2, by: null });

    renameSync(join(dir, 'Added.md'), join(dir, 'Renamed.md'));
    env.service.tick(true);
    expect(env.repo.get(added.id)?.file).toBe('Renamed.md'); // same note, not delete + add

    unlinkSync(join(dir, 'Renamed.md'));
    env.service.tick(true);
    expect(env.repo.get(added.id)).toBeUndefined();
    expect(events.at(-1)).toEqual({ type: 'deleted', id: added.id });
  });

  it('keeps ids and revisions across restarts', async () => {
    await api('PUT', `/api/notes/${ID}`, { ...C1, baseRev: 0, content: '# Persistent' });
    const { NoteRepo } = await import('../server/repo.ts');
    const reopened = new NoteRepo(env.dir);
    const scan = reopened.open();
    expect(scan).toEqual({ changed: [], removed: [] });
    expect(reopened.get(ID)).toMatchObject({ rev: 1, file: 'Persistent.md' });
    expect(reopened.secret).toBe(env.repo.secret);
  });
});

describe('state.json from before separate titles', () => {
  it('gives the existing notes no title, so they keep showing their first line', async () => {
    const { mkdtempSync, writeFileSync: write, readFileSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { NoteRepo } = await import('../server/repo.ts');
    const dir = mkdtempSync(join(tmpdir(), 'yanotes-migrate-'));
    mkdirSync(join(dir, 'notes'));
    write(join(dir, 'notes', 'Plan.md'), '# Plan\nbody');
    const note = { id: ID, file: 'Plan.md', rev: 3, title: 'Plan', createdAt: 1, updatedAt: 2, by: null, hash: '', size: 0, mtimeMs: 0 };
    write(join(dir, 'state.json'), JSON.stringify({ version: 1, secret: 's', notes: [note] }));
    const repo = new NoteRepo(dir);
    repo.open();
    expect(repo.get(ID)).toMatchObject({ title: '', file: 'Plan.md' });
    expect(repo.syncFileName(ID)).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).version).toBe(2);
  });
});
