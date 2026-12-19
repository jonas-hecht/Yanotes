import { describe, expect, it } from 'vitest';
import { conflictCopyTitle, excerptOf, fileBaseName, isValidId, newId, titleOf } from '../shared/notes.ts';

describe('titleOf', () => {
  it('uses the first non-empty line without markdown', () => {
    expect(titleOf('\n\n# Hello *World*\nbody')).toBe('Hello World');
    expect(titleOf('## Plan ##')).toBe('Plan');
    expect(titleOf('- [ ] buy **milk**')).toBe('buy milk');
    expect(titleOf('> [Link](http://x) text')).toBe('Link text');
    expect(titleOf('```\ncode\n```')).toBe('code');
    expect(titleOf('   ')).toBe('');
  });
});

describe('excerptOf', () => {
  it('joins the lines, optionally after the first one', () => {
    expect(excerptOf('# T\n- a\n- b\n\nc')).toBe('T · a · b · c');
    expect(excerptOf('# T\n- a\n- b\n\nc', true)).toBe('a · b · c');
    expect(excerptOf('only line', true)).toBe('');
    expect(excerptOf('# T\nSome _italic_, *more*.\n\n---\n```\ncode\n```', true)).toBe('Some italic, more. · code');
    expect(excerptOf('snake_case_name')).toBe('snake_case_name');
  });
});

describe('fileBaseName', () => {
  it('removes characters not allowed in file names', () => {
    expect(fileBaseName('a/b\\c:d*e?f"g<h>i|j')).toBe('a b c d e f g h i j');
    expect(fileBaseName('..hidden')).toBe('hidden');
    expect(fileBaseName('trailing. ')).toBe('trailing');
    expect(fileBaseName('')).toBe('Untitled');
    expect(fileBaseName('x'.repeat(200))).toHaveLength(80);
  });
});

describe('conflictCopyTitle', () => {
  it('marks the title', () => {
    expect(conflictCopyTitle('Plan', 'Phone', new Date(2026, 0, 2, 3, 4))).toBe('Plan (conflicted copy, Phone, 2026-01-02 03:04)');
    expect(conflictCopyTitle(' ', 'PC', new Date(2026, 0, 2, 3, 4))).toBe('Untitled (conflicted copy, PC, 2026-01-02 03:04)');
  });
});

describe('ids', () => {
  it('generates valid v4 uuids', () => {
    const id = newId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(isValidId(id)).toBe(true);
    expect(isValidId('../etc')).toBe(false);
  });
});
