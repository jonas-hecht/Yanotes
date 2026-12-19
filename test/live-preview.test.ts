import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { buildDecorations, revealedLines } from '../web/src/components/editor/live-preview.ts';
import { diff } from '../web/src/components/editor/diff.ts';

function decorate(doc: string, cursor: number | null) {
  let state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
  if (cursor !== null) state = state.update({ selection: EditorSelection.cursor(cursor) }).state;
  ensureSyntaxTree(state, state.doc.length, 5000);
  const set = buildDecorations(state, revealedLines(state, cursor !== null));
  const hidden: string[] = [];
  const widgets: string[] = [];
  const lines: Record<number, string> = {};
  set.between(0, doc.length, (from, to, d) => {
    const spec = d.spec as { widget?: { constructor: { name: string } }; class?: string; attributes?: { class?: string } };
    if (from === to && spec.attributes?.class === undefined && spec.class && !spec.widget) {
      lines[state.doc.lineAt(from).number] = spec.class;
    } else if (spec.widget) {
      widgets.push(`${spec.widget.constructor.name}@${state.doc.sliceString(from, to)}`);
    } else if (!spec.class && !spec.attributes) {
      hidden.push(state.doc.sliceString(from, to));
    }
  });
  return { hidden, widgets, lines };
}

describe('live preview', () => {
  const doc = '# Title\nSome **bold** and `code`, a [link](https://x.y).\n- [ ] task\n- [x] done\n- item\n> quote';

  it('hides markdown syntax when the cursor is elsewhere', () => {
    const { hidden, widgets, lines } = decorate(doc, null);
    expect(hidden).toEqual(['# ', '**', '**', '`', '`', '[', '](https://x.y)', '- ', '- ', '> ']);
    expect(widgets).toEqual(['CheckboxWidget@[ ]', 'CheckboxWidget@[x]', 'BulletWidget@-']);
    expect(lines[1]).toContain('cm-h1');
    expect(lines[6]).toContain('cm-quote');
  });

  it('shows the syntax on the line with the cursor', () => {
    const { hidden } = decorate(doc, doc.indexOf('bold'));
    expect(hidden).toEqual(['# ', '- ', '- ', '> ']);
  });
});

describe('editor diff', () => {
  it('computes the minimal change', () => {
    expect(diff('hello world', 'hello brave world')).toEqual({ from: 6, to: 6, insert: 'brave ' });
    expect(diff('abc', 'abc')).toEqual({ from: 3, to: 3, insert: '' });
    expect(diff('aaa', 'aa')).toEqual({ from: 2, to: 3, insert: '' });
  });
});
