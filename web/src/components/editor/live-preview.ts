import { syntaxTree } from '@codemirror/language';
import type { EditorState, Range } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view';
import type { SyntaxNodeRef } from '@lezer/common';

/**
 * "Live preview": the markdown is formatted where it is written – headings are big, **bold** is bold,
 * and so on. The syntax characters (#, **, `, link URLs, …) are hidden, except on the lines with the
 * cursor, where they can be edited. Task list items get real checkboxes.
 */

class CheckboxWidget extends WidgetType {
  readonly checked: boolean;
  constructor(checked: boolean) {
    super();
    this.checked = checked;
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked;
  }
  toDOM() {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'cm-task-checkbox';
    box.checked = this.checked;
    box.setAttribute('aria-label', this.checked ? 'Done' : 'Not done');
    return box;
  }
  ignoreEvent() {
    return false;
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-bullet';
    s.textContent = '•';
    return s;
  }
}

const hide = Decoration.replace({});
const bullet = Decoration.replace({ widget: new BulletWidget() });
const checkbox = [Decoration.replace({ widget: new CheckboxWidget(false) }), Decoration.replace({ widget: new CheckboxWidget(true) })];
const inlineCode = Decoration.mark({ class: 'cm-inline-code' });
const taskDone = Decoration.mark({ class: 'cm-task-done' });
const listMark = Decoration.mark({ class: 'cm-list-mark' });

/** Lines (1-based numbers) whose syntax is shown because the cursor or selection is on them. */
export function revealedLines(state: EditorState, active: boolean): Set<number> {
  const lines = new Set<number>();
  if (!active) return lines;
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let l = a; l <= b; l++) lines.add(l);
  }
  return lines;
}

export function buildDecorations(
  state: EditorState,
  reveal: Set<number>,
  ranges: readonly { from: number; to: number }[] = [{ from: 0, to: state.doc.length }],
): DecorationSet {
  const doc = state.doc;
  const decos: Range<Decoration>[] = [];
  const lineClasses = new Map<number, Set<string>>();
  const addLine = (pos: number, cls: string) => {
    const from = doc.lineAt(pos).from;
    let set = lineClasses.get(from);
    if (!set) lineClasses.set(from, (set = new Set()));
    set.add(cls);
  };
  const eachLine = (from: number, to: number, fn: (lineFrom: number, first: boolean, last: boolean) => void) => {
    const first = doc.lineAt(from).number;
    const last = doc.lineAt(Math.max(from, to - (to > from && doc.sliceString(to - 1, to) === '\n' ? 1 : 0))).number;
    for (let l = first; l <= last; l++) fn(doc.line(l).from, l === first, l === last);
  };
  const shown = (pos: number) => reveal.has(doc.lineAt(pos).number);
  const hideRange = (from: number, to: number) => {
    if (to > from) decos.push(hide.range(from, to));
  };
  const selectionTouches = (from: number, to: number) => state.selection.ranges.some((r) => r.from <= to && r.to >= from);
  const nextIsSpace = (pos: number) => doc.sliceString(pos, pos + 1) === ' ';

  const enter = (node: SyntaxNodeRef): void => {
    const { name, from, to } = node;
    const heading = /^(ATX|Setext)Heading(\d)$/.exec(name);
    if (heading) {
      addLine(from, 'cm-h');
      addLine(from, `cm-h${heading[2]}`);
      return;
    }
    switch (name) {
      case 'HeaderMark': {
        if (node.node.parent?.name.startsWith('Setext') || shown(from)) return;
        const line = doc.lineAt(from);
        if (from === line.from || doc.sliceString(line.from, from).trim() === '') {
          hideRange(from, nextIsSpace(to) ? to + 1 : to); // opening "## "
        } else {
          let start = from; // closing " ##"
          while (start > line.from && doc.sliceString(start - 1, start) === ' ') start--;
          hideRange(start, to);
        }
        return;
      }
      case 'EmphasisMark':
      case 'StrikethroughMark':
        if (!shown(from)) hideRange(from, to);
        return;
      case 'InlineCode':
        decos.push(inlineCode.range(from, to));
        return;
      case 'CodeMark':
        if (node.node.parent?.name === 'InlineCode' && !shown(from)) hideRange(from, to);
        return;
      case 'FencedCode':
      case 'CodeBlock':
        eachLine(from, to, (lf, first, last) => {
          addLine(lf, 'cm-codeblock');
          if (first) addLine(lf, 'cm-codeblock-first');
          if (last) addLine(lf, 'cm-codeblock-last');
        });
        return;
      case 'Blockquote':
        eachLine(from, to, (lf) => addLine(lf, 'cm-quote'));
        return;
      case 'QuoteMark':
        if (!shown(from)) hideRange(from, nextIsSpace(to) ? to + 1 : to);
        return;
      case 'HorizontalRule':
        addLine(from, 'cm-hr');
        if (!shown(from)) hideRange(from, to);
        return;
      case 'Link': {
        const marks = node.node.getChildren('LinkMark');
        const url = node.node.getChild('URL');
        if (!url || marks.length < 2) return;
        const href = doc.sliceString(url.from, url.to);
        if (marks[1].from > marks[0].to) {
          decos.push(Decoration.mark({ class: 'cm-link', attributes: { 'data-href': href } }).range(marks[0].to, marks[1].from));
        }
        if (!shown(from)) {
          hideRange(marks[0].from, marks[0].to);
          hideRange(marks[1].from, to);
        }
        return;
      }
      case 'URL': {
        const parent = node.node.parent?.name;
        if (parent === 'Link' || parent === 'Image' || parent === 'LinkReference') return;
        const href = doc.sliceString(from, to);
        const full = /^[a-z][a-z0-9+.-]*:/i.test(href) ? href : /@/.test(href) ? `mailto:${href}` : `https://${href}`;
        decos.push(Decoration.mark({ class: 'cm-link', attributes: { 'data-href': full } }).range(from, to));
        return;
      }
      case 'TaskMarker': {
        const checked = /x/i.test(doc.sliceString(from, to));
        if (!selectionTouches(from, to) || !reveal.size) decos.push(checkbox[checked ? 1 : 0].range(from, to));
        const task = node.node.parent;
        const textFrom = nextIsSpace(to) ? to + 1 : to;
        if (checked && task && task.to > textFrom) decos.push(taskDone.range(textFrom, task.to));
        return;
      }
      case 'ListMark': {
        const item = node.node.parent;
        const list = item?.parent;
        if (list?.name !== 'BulletList' || shown(from)) {
          decos.push(listMark.range(from, to));
          return;
        }
        if (item?.getChild('Task')) hideRange(from, nextIsSpace(to) ? to + 1 : to);
        else decos.push(bullet.range(from, to));
        return;
      }
    }
  };

  const tree = syntaxTree(state);
  for (const r of ranges) tree.iterate({ from: r.from, to: r.to, enter });
  for (const [from, classes] of lineClasses) decos.push(Decoration.line({ class: [...classes].join(' ') }).range(from));
  return Decoration.set(decos, true);
}

function isActive(view: EditorView): boolean {
  return view.hasFocus && !view.state.readOnly;
}

/** Toggles the task marker ("[ ]" / "[x]") that starts at `pos`. */
function toggleTask(view: EditorView, pos: number): boolean {
  const text = view.state.doc.sliceString(pos, pos + 3);
  if (!/^\[[ xX]\]$/.test(text)) return false;
  view.dispatch({ changes: { from: pos + 1, to: pos + 2, insert: text[1] === ' ' ? 'x' : ' ' }, userEvent: 'input.toggle' });
  return true;
}

export interface LivePreviewOptions {
  /** A checkbox was clicked in a read-only note; `apply` toggles it once the note is editable. */
  onReadOnlyToggle?: (apply: () => void) => void;
}

export function livePreview(opts: LivePreviewOptions = {}) {
  /** The link pressed in mousedown, opened by the following click. */
  let pressedLink: string | null = null;
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view.state, revealedLines(view.state, isActive(view)), view.visibleRanges);
      }
      update(u: ViewUpdate) {
        if (
          u.docChanged ||
          u.viewportChanged ||
          u.selectionSet ||
          u.focusChanged ||
          u.startState.readOnly !== u.state.readOnly ||
          syntaxTree(u.startState) !== syntaxTree(u.state)
        ) {
          this.decorations = buildDecorations(u.state, revealedLines(u.state, isActive(u.view)), u.view.visibleRanges);
        }
      }
    },
    {
      decorations: (v) => v.decorations,
      eventHandlers: {
        mousedown(e, view) {
          const target = e.target as HTMLElement;
          if (target.classList.contains('cm-task-checkbox')) {
            e.preventDefault();
            const pos = view.posAtDOM(target);
            if (!view.state.readOnly) return toggleTask(view, pos);
            opts.onReadOnlyToggle?.(() => toggleTask(view, pos));
            return true;
          }
          // A click opens a link shown as a link. On the line with the cursor (markdown shown for editing) it
          // places the cursor, and Ctrl/Cmd + click opens the link.
          pressedLink = null;
          const link = target.closest('.cm-link') as HTMLElement | null;
          if (link?.dataset.href && e.button === 0 && !e.shiftKey) {
            const line = view.state.doc.lineAt(view.posAtDOM(link)).number;
            if (e.ctrlKey || e.metaKey || !revealedLines(view.state, isActive(view)).has(line)) {
              e.preventDefault(); // keeps the cursor (and the phone keyboard) where it is
              pressedLink = link.dataset.href;
              return true;
            }
          }
          return false;
        },
        click(e) {
          const href = pressedLink;
          pressedLink = null;
          const link = (e.target as HTMLElement).closest('.cm-link') as HTMLElement | null;
          if (!href || link?.dataset.href !== href) return false;
          e.preventDefault();
          window.open(href, '_blank', 'noopener,noreferrer');
          return true;
        },
      },
    },
  );
  return plugin;
}
