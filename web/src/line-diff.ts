import { diff } from './components/editor/diff.ts';

export interface DiffLine {
  type: ' ' | '-' | '+';
  text: string;
  /** Range of `text` that differs from the line it replaces. */
  mark?: [from: number, to: number];
}

export interface Hunk {
  /** As in git: `@@ -1,3 +1,4 @@` */
  header: string;
  lines: DiffLine[];
}

/** The search is quadratic in the number of changed lines; beyond this, everything counts as replaced. */
const MAX_CHANGES = 2000;

/** Line diff from `a` to `b` like `git diff`: only the changes, with some unchanged lines around them. */
export function lineDiff(a: string, b: string, context = 3): Hunk[] {
  const lines = compare(a.split('\n'), b.split('\n'));
  markReplaced(lines);

  const hunks: Hunk[] = [];
  let aLine = 1;
  let bLine = 1;
  let i = 0;
  while (i < lines.length) {
    const first = lines.findIndex((l, k) => k >= i && l.type !== ' ');
    if (first < 0) break;
    const start = Math.max(i, first - context);
    aLine += start - i;
    bLine += start - i;
    let last = first;
    for (let k = first; k < lines.length && k - last <= 2 * context + 1; k++) if (lines[k].type !== ' ') last = k;
    const end = Math.min(lines.length, last + context + 1);
    const part = lines.slice(start, end);
    const aCount = part.filter((l) => l.type !== '+').length;
    const bCount = part.filter((l) => l.type !== '-').length;
    hunks.push({ header: `@@ -${range(aLine, aCount)} +${range(bLine, bCount)} @@`, lines: part });
    aLine += aCount;
    bLine += bCount;
    i = end;
  }
  return hunks;
}

function range(line: number, count: number): string {
  if (count === 1) return `${line}`;
  return `${count === 0 ? line - 1 : line},${count}`;
}

function compare(a: string[], b: string[]): DiffLine[] {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < Math.min(a.length, b.length) - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;

  const same = (text: string): DiffLine => ({ type: ' ', text });
  const out = a.slice(0, s).map(same);
  const midA = a.slice(s, a.length - e);
  const midB = b.slice(s, b.length - e);
  let x = 0;
  let y = 0;
  for (const [mx, my] of [...matches(midA, midB), [midA.length, midB.length]]) {
    while (x < mx) out.push({ type: '-', text: midA[x++] });
    while (y < my) out.push({ type: '+', text: midB[y++] });
    if (x < midA.length && y < midB.length) out.push(same(midA[x]));
    x++;
    y++;
  }
  return out.concat(a.slice(a.length - e).map(same));
}

/** Index pairs of the lines both have in common (Myers' algorithm). */
function matches(a: string[], b: string[]): [number, number][] {
  const max = Math.min(a.length + b.length, MAX_CHANGES);
  const v = new Int32Array(2 * max + 3);
  const at = max + 1;
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(at - d - 1, at + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[at + k - 1] < v[at + k + 1]) ? v[at + k + 1] : v[at + k - 1] + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      v[at + k] = x;
      if (x >= a.length && x - k >= b.length) return backtrack(trace, a.length, b.length);
    }
  }
  return [];
}

function backtrack(trace: Int32Array[], x: number, y: number): [number, number][] {
  const out: [number, number][] = [];
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d];
    const at = d + 1;
    const k = x - y;
    const down = k === -d || (k !== d && v[at + k - 1] < v[at + k + 1]);
    const prevX = d === 0 ? 0 : down ? v[at + k + 1] : v[at + k - 1];
    const prevY = d === 0 ? 0 : prevX - (down ? k + 1 : k - 1);
    while (x > prevX && y > prevY) out.push([--x, --y]);
    x = prevX;
    y = prevY;
  }
  return out.reverse();
}

/** A paragraph is a single line, so a changed word needs to stand out within it. */
function markReplaced(lines: DiffLine[]): void {
  for (let i = 0; i < lines.length; ) {
    let mid = i;
    while (lines[mid]?.type === '-') mid++;
    let end = mid;
    while (lines[end]?.type === '+') end++;
    if (mid - i === end - mid) for (let k = i; k < mid; k++) markPair(lines[k], lines[k + mid - i]);
    i = Math.max(end, i + 1);
  }
}

function markPair(a: DiffLine, b: DiffLine): void {
  const word = (s: string, i: number) => /\S/.test(s[i] ?? '');
  const change = diff(a.text, b.text);
  let from = change.from;
  let toA = change.to;
  let toB = from + change.insert.length;
  if (word(a.text, from) || word(b.text, from)) while (word(a.text, from - 1)) from--;
  if (word(a.text, toA - 1) || word(b.text, toB - 1)) {
    while (word(a.text, toA)) {
      toA++;
      toB++;
    }
  }
  const common = a.text.slice(0, from) + a.text.slice(toA);
  if (common.trim().length * 3 < Math.min(a.text.length, b.text.length)) return; // unrelated lines
  if (toA > from) a.mark = [from, toA];
  if (toB > from) b.mark = [from, toB];
}
