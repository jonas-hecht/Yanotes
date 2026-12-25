import { describe, expect, it } from 'vitest';
import { lineDiff } from '../web/src/line-diff.ts';

const text = (a: string, b: string, context?: number) =>
  lineDiff(a, b, context).flatMap((h) => [h.header, ...h.lines.map((l) => l.type + l.text)]);

describe('lineDiff', () => {
  it('is empty for equal texts', () => {
    expect(lineDiff('a\nb', 'a\nb')).toEqual([]);
  });

  it('shows removed before added lines with context, like git', () => {
    expect(text('# Shopping\n- milk\n- from phone\n- tea', '# Shopping\n- milk\n- from PC\n- tea')).toEqual([
      '@@ -1,4 +1,4 @@',
      ' # Shopping',
      ' - milk',
      '-- from phone',
      '+- from PC',
      ' - tea',
    ]);
  });

  it('splits distant changes into hunks and joins close ones', () => {
    const a = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
    const far = a.map((l, i) => (i === 1 || i === 17 ? `${l}!` : l));
    expect(lineDiff(a.join('\n'), far.join('\n')).map((h) => h.header)).toEqual(['@@ -1,5 +1,5 @@', '@@ -15,6 +15,6 @@']);
    const hunksAtDistance = (n: number) => lineDiff(a.join('\n'), a.map((l, i) => (i === 4 || i === 4 + n ? `${l}!` : l)).join('\n')).length;
    expect(hunksAtDistance(7)).toBe(1);
    expect(hunksAtDistance(8)).toBe(2);
  });

  it('numbers pure insertions and deletions like git', () => {
    expect(text('a\nb', 'a\nx\nb', 0)).toEqual(['@@ -1,0 +2 @@', '+x']);
    expect(text('a\nx\nb', 'a\nb', 0)).toEqual(['@@ -2 +1,0 @@', '-x']);
  });

  it('reproduces both texts for arbitrary changes', () => {
    let seed = 1;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 300; i++) {
      const make = () => Array.from({ length: 1 + rnd(12) }, () => 'abcd'[rnd(4)]).join('\n');
      const [a, b] = [make(), make()];
      if (a === b) continue;
      const lines = lineDiff(a, b, 100).flatMap((h) => h.lines);
      expect(lines.filter((l) => l.type !== '+').map((l) => l.text).join('\n')).toBe(a);
      expect(lines.filter((l) => l.type !== '-').map((l) => l.text).join('\n')).toBe(b);
    }
  });

  it('stays fast when everything differs', () => {
    const make = (p: string) => Array.from({ length: 20_000 }, (_, i) => p + i).join('\n');
    const lines = lineDiff(make('a'), make('b')).flatMap((h) => h.lines);
    expect(lines).toHaveLength(40_000);
  });

  it('marks the changed words of a replaced line', () => {
    const marked = (a: string, b: string) =>
      lineDiff(a, b).flatMap((h) => h.lines.map((l) => (l.mark ? l.text.slice(...l.mark) : null)));
    expect(marked('meet at noon on Friday', 'meet at night on Friday')).toEqual(['noon', 'night']);
    expect(marked('- milk', '- milk and eggs')).toEqual([null, ' and eggs']);
    expect(marked('see you 😀 soon', 'see you 😁 soon')).toEqual(['😀', '😁']);
    expect(marked('something', 'unrelated text')).toEqual([null, null]);
  });
});
