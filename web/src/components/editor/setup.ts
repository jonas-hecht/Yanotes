import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { drawSelection, EditorView, keymap, placeholder } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { livePreview, type LivePreviewOptions } from './live-preview.ts';

const highlight = HighlightStyle.define([
  { tag: [t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6], fontWeight: '700' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through', color: 'var(--text-2)' },
  { tag: t.link, color: 'var(--accent)' },
  { tag: t.url, color: 'var(--text-3)' },
  { tag: [t.processingInstruction, t.contentSeparator, t.labelName], color: 'var(--text-3)' },
  { tag: t.monospace, fontFamily: 'var(--font-mono)', fontSize: '0.92em' },
  { tag: t.quote, color: 'var(--text-2)' },
  { tag: t.escape, color: 'var(--text-3)' },
]);

/** The editor's look; colors come from the app's CSS variables, so it follows the light/dark theme. */
const theme = EditorView.theme({
  '&': {
    color: 'var(--text)',
    backgroundColor: 'transparent',
    fontSize: '16px',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font)', lineHeight: '1.65' },
  '.cm-content': { padding: '4px 0 30vh', caretColor: 'var(--accent)' },
  '.cm-line': { padding: '0' },
  '.cm-cursor, .cm-dropCursor': { borderLeft: '2px solid var(--accent)' },
  '.cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    background: 'var(--selection) !important',
  },
  '.cm-content ::selection': { background: 'var(--selection) !important' },
  '.cm-placeholder': { color: 'var(--text-3)' },

  '.cm-h': { lineHeight: '1.3' },
  '.cm-h1': { fontSize: '1.75em', paddingTop: '0.5em', paddingBottom: '0.15em' },
  '.cm-h2': { fontSize: '1.4em', paddingTop: '0.45em', paddingBottom: '0.1em' },
  '.cm-h3': { fontSize: '1.2em', paddingTop: '0.35em' },
  '.cm-h4, .cm-h5, .cm-h6': { fontSize: '1.05em', paddingTop: '0.3em' },
  '.cm-line.cm-h1:first-child, .cm-line.cm-h2:first-child, .cm-line.cm-h3:first-child': { paddingTop: '0' },

  '.cm-inline-code': {
    background: 'var(--code-bg)',
    borderRadius: '4px',
    padding: '0.1em 0.25em',
  },
  '.cm-codeblock': {
    fontFamily: 'var(--font-mono)',
    fontSize: '0.88em',
    background: 'var(--code-bg)',
    padding: '0 12px !important',
    lineHeight: '1.55',
  },
  '.cm-codeblock-first': { borderTopLeftRadius: '8px', borderTopRightRadius: '8px', paddingTop: '6px !important' },
  '.cm-codeblock-last': { borderBottomLeftRadius: '8px', borderBottomRightRadius: '8px', paddingBottom: '6px !important' },
  '.cm-quote': {
    borderLeft: '3px solid var(--border-strong)',
    paddingLeft: '14px !important',
    color: 'var(--text-2)',
  },
  '.cm-hr': {
    backgroundImage: 'linear-gradient(var(--border-strong), var(--border-strong))',
    backgroundSize: '100% 1px',
    backgroundRepeat: 'no-repeat',
    backgroundPosition: 'center',
  },
  '.cm-link': { color: 'var(--accent)', textDecoration: 'underline', textDecorationColor: 'color-mix(in srgb, var(--accent) 40%, transparent)', textUnderlineOffset: '2px' },
  '&.cm-readonly .cm-link, .cm-link:hover': { cursor: 'pointer' },
  '.cm-bullet': { color: 'var(--accent)', fontWeight: '700', display: 'inline-block', minWidth: '0.6em' },
  '.cm-list-mark': { color: 'var(--accent)' },
  '.cm-task-checkbox': {
    width: '1.05em',
    height: '1.05em',
    margin: '0 0.35em 0 0.05em',
    verticalAlign: '-0.15em',
    accentColor: 'var(--accent)',
    cursor: 'pointer',
  },
  '.cm-task-done': { color: 'var(--text-2)', textDecoration: 'line-through' },
});

export interface SetupOptions extends LivePreviewOptions {
  /** Ctrl/Cmd+E: start/stop editing. */
  onToggleEdit?: () => void;
}

export function editorExtensions(opts: SetupOptions): Extension[] {
  return [
    history(),
    drawSelection(),
    EditorView.lineWrapping,
    indentUnit.of('  '),
    markdown({ base: markdownLanguage, addKeymap: true }),
    syntaxHighlighting(highlight),
    livePreview(opts),
    placeholder('Start writing… The first line is the title.'),
    keymap.of([
      { key: 'Mod-e', run: () => (opts.onToggleEdit?.(), true), preventDefault: true },
      ...defaultKeymap,
      ...historyKeymap,
      indentWithTab,
    ]),
    EditorView.contentAttributes.of({ spellcheck: 'true', autocapitalize: 'sentences', autocorrect: 'on' }),
    theme,
  ];
}
