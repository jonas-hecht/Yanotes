/** Pure helpers on note content, used by server and client. */

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function isValidId(id: string): boolean {
  return ID_RE.test(id);
}

/**
 * Random UUID v4. `crypto.randomUUID` only exists in secure contexts (https/localhost), but Yanotes
 * may be served over plain http in a LAN – `getRandomValues` is available everywhere.
 */
export function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Removes markdown syntax from a single line for display (titles, excerpts). */
export function plainLine(line: string): string {
  return line
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/\s+#+\s*$/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|[\s([{"'])[*_](?=\S)/g, '$1')
    .replace(/(\S)[*_](?=[\s.,;:!?)\]}"']|$)/g, '$1')
    .trim();
}

/** The first non-empty line, without markdown syntax. */
export function titleOf(content: string): string {
  for (const line of content.split('\n')) {
    if (NO_TEXT_RE.test(line)) continue;
    const t = plainLine(line);
    if (t) return t.length > 120 ? t.slice(0, 119) + '…' : t;
  }
  return '';
}

/** Lines without text: horizontal rules, code fences, table separators. */
const NO_TEXT_RE = /^\s*(```|~~~|([-*_]\s*){3,}$|\|?[\s:|-]+\|[\s:|-]*$)/;

/** Text after the title, as one line, for list previews. */
export function excerptOf(content: string, max = 140): string {
  const lines = content.split('\n');
  let seenTitle = false;
  const parts: string[] = [];
  let len = 0;
  for (const line of lines) {
    if (NO_TEXT_RE.test(line)) continue;
    const t = plainLine(line);
    if (!t) continue;
    if (!seenTitle) {
      seenTitle = true;
      continue;
    }
    parts.push(t);
    len += t.length + 1;
    if (len > max) break;
  }
  const s = parts.join(' · ');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/**
 * Content of the separate note that keeps a client's changes it could not upload because the note was
 * changed or deleted elsewhere in the meantime. The first line (= title) gets a marker.
 */
export function conflictCopyContent(content: string, device: string, when: Date): string {
  const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`;
  const marker = `(conflicted copy, ${device}, ${stamp})`;
  const lines = content.split('\n');
  const idx = lines.findIndex((l) => l.trim() !== '');
  if (idx === -1) return marker;
  lines[idx] = `${lines[idx].replace(/\s+$/, '')} ${marker}`;
  return lines.join('\n');
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * File name (without extension) for a note title: keeps it readable, removes characters that are not
 * allowed on common file systems.
 */
export function fileBaseName(title: string): string {
  const s = title
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '');
  const cut = s.length > 80 ? s.slice(0, 80).trim() : s;
  return cut || 'Untitled';
}
