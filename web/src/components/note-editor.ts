import { redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { Annotation, Compartment, EditorState, Transaction, type Extension } from '@codemirror/state';
import { EditorView, type ViewUpdate } from '@codemirror/view';
import { css, html, LitElement, nothing } from 'lit';
import { lineDiff, type DiffLine } from '../line-diff.ts';
import { engine } from '../state.ts';
import { fmtAgo, icon, shared, toast } from '../styles.ts';
import type { NoteView } from '../sync.ts';
import { diff } from './editor/diff.ts';
import { editorExtensions } from './editor/setup.ts';

/** Marks editor transactions that apply content coming from the sync engine (not typed here). */
const fromSync = Annotation.define<boolean>();

/** Keeps the editor focused (and the phone keyboard open) when pressing undo/redo. */
const keepFocus = (e: Event) => e.preventDefault();

export class YnNoteEditor extends LitElement {
  static styles = [
    shared,
    css`
      :host {
        display: flex;
        flex-direction: column;
        min-height: 100%;
      }
      .toolbar {
        position: sticky;
        top: var(--header-h, 0px);
        z-index: 5;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 8px 10px;
        background: color-mix(in srgb, var(--surface) 92%, transparent);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        border-bottom: 1px solid var(--border);
        border-radius: 14px 14px 0 0;
      }
      :host([narrow]) .toolbar {
        border-radius: 0;
        padding: 6px 8px;
      }
      .status {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        flex: 1;
      }
      .status .meta {
        font-size: 12px;
        color: var(--text-2);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .sep {
        width: 1px;
        align-self: stretch;
        margin: 6px 2px;
        background: var(--border);
      }
      .sheet {
        flex: 1;
        padding: 18px 28px 0;
        max-width: 860px;
        width: 100%;
        margin: 0 auto;
        cursor: text;
      }
      :host([narrow]) .sheet {
        padding: 12px 16px 0;
      }
      .sheet.readonly {
        cursor: default;
      }
      dialog input {
        width: 100%;
      }
      .conflict {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 8px 8px 8px 16px;
        font-size: 13px;
        color: var(--warn-text);
        background: var(--warn-bg);
      }
      #diff {
        width: min(860px, calc(100vw - 32px));
        max-height: calc(100dvh - 32px);
      }
      #diff[open] {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      :host([narrow]) #diff {
        padding: 14px;
      }
      #diff h3 {
        margin: 0;
      }
      .diff {
        overflow: auto;
        min-height: 0;
        border: 1px solid var(--border);
        border-radius: 9px;
        font: 13px/1.5 ui-monospace, monospace;
      }
      .diff .line {
        display: flex;
        min-height: 1.5em;
        padding: 0 10px 0 0;
      }
      .diff .sign {
        flex: none;
        width: 24px;
        text-align: center;
        user-select: none;
      }
      .diff .text {
        min-width: 0;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      .diff .del {
        color: var(--bad-text);
        background: var(--bad-bg);
      }
      .diff .add {
        color: var(--good-text);
        background: var(--good-bg);
      }
      .diff mark {
        color: inherit;
        border-radius: 3px;
        background: color-mix(in srgb, currentColor 24%, transparent);
      }
      .diff .files {
        font-weight: 600;
        border-bottom: 1px solid var(--border);
      }
      .diff .hunk {
        padding: 2px 10px;
        color: var(--text-2);
        background: var(--surface-2);
      }
      .diff .same {
        padding: 10px;
        color: var(--text-2);
      }
      @media (max-width: 420px) {
        .label {
          display: none;
        }
        button.labelled {
          padding: 0;
          width: 40px;
        }
      }
    `,
  ];

  static properties = {
    noteId: { attribute: false },
    narrow: { type: Boolean, reflect: true },
    busy: { state: true },
    diffOpen: { state: true },
  };
  declare noteId: string | null;
  declare narrow: boolean;
  declare busy: boolean;
  declare diffOpen: boolean;

  private view: EditorView | null = null;
  private readonly editableConf = new Compartment();
  private shownId: string | null = null;
  private shownEditable = false;
  private syncQueued = false;
  private unsub: (() => void) | null = null;
  private ticker: number | null = null;

  constructor() {
    super();
    this.noteId = null;
    this.narrow = false;
    this.busy = false;
    this.diffOpen = false;
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.unsub = engine.subscribe(() => this.queueSync());
    // countdown while editing offline
    this.ticker = window.setInterval(() => {
      if (this.noteId && engine.isEditing(this.noteId) && !engine.online) this.requestUpdate();
    }, 1000);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsub?.();
    if (this.ticker) clearInterval(this.ticker);
    this.view?.destroy();
    this.view = null;
    this.shownId = null;
  }

  protected updated(): void {
    const host = this.renderRoot.querySelector('.cm-host') as HTMLElement | null;
    if (!host) return;
    if (!this.view) this.view = new EditorView({ parent: host, root: this.renderRoot as ShadowRoot });
    if (this.noteId !== this.shownId) this.load();
  }

  /** Focuses the editor (used for new notes). */
  focusEditor(): void {
    this.view?.focus();
  }

  // ---------------------------------------------------------------- editor <-> engine

  private editableExt(editable: boolean): Extension {
    return [
      EditorView.editable.of(editable),
      EditorState.readOnly.of(!editable),
      editable ? [] : EditorView.editorAttributes.of({ class: 'cm-readonly' }),
    ];
  }

  private load(): void {
    const id = this.noteId;
    const v = id ? engine.view(id) : undefined;
    if (!this.view || !id || !v) return;
    this.shownId = id;
    this.shownEditable = v.editable;
    this.view.setState(
      EditorState.create({
        doc: v.content,
        extensions: [
          this.editableConf.of(this.editableExt(v.editable)),
          editorExtensions({
            // a checkbox in a note that cannot be edited right now
            onReadOnlyToggle: (apply) => void this.takeOver().then((ok) => ok && apply()),
          }),
          EditorView.updateListener.of((u) => this.onUpdate(u)),
        ],
      }),
    );
    window.scrollTo({ top: 0 });
    if (v.editable && !v.content) this.view.focus();
  }

  private onUpdate(u: ViewUpdate): void {
    const id = this.shownId;
    if (!id) return;
    if (u.docChanged && !u.transactions.some((tr) => tr.annotation(fromSync))) {
      // refused if the note just became read-only: the sync below puts the engine's text back
      if (!engine.edit(id, u.state.doc.toString())) this.queueSync();
    } else if (u.selectionSet && u.view.hasFocus) {
      engine.touch();
    }
    if (u.docChanged || u.transactions.length) this.requestUpdate(); // undo/redo availability
  }

  private queueSync(): void {
    if (this.syncQueued) return;
    this.syncQueued = true;
    // never dispatch from inside an editor update (engine.edit notifies synchronously)
    queueMicrotask(() => {
      this.syncQueued = false;
      this.sync();
    });
  }

  /** Brings the editor in line with the engine: content changed elsewhere, editability. */
  private sync(): void {
    this.requestUpdate();
    const id = this.noteId;
    const view = this.view;
    if (!id || !view || this.shownId !== id) return;
    const v = engine.view(id);
    if (!v) return;
    const effects = [];
    if (v.editable !== this.shownEditable) {
      this.shownEditable = v.editable;
      effects.push(this.editableConf.reconfigure(this.editableExt(v.editable)));
    }
    const doc = view.state.doc.toString();
    if (v.content !== doc) {
      view.dispatch({
        changes: diff(doc, v.content),
        effects,
        annotations: [fromSync.of(true), Transaction.addToHistory.of(false)],
      });
    } else if (effects.length) {
      view.dispatch({ effects });
    }
  }

  // ---------------------------------------------------------------- actions

  /**
   * Makes a note editable that is not right now: takes the lock over from the device editing it (after
   * asking), or explains why it is read-only. Synced notes nobody edits need no action: typing takes the
   * lock.
   */
  private async takeOver(): Promise<boolean> {
    const id = this.noteId;
    if (!id || this.busy) return false;
    const v = engine.view(id);
    if (!v) return false;
    if (v.editable) return true;
    if (!engine.online) {
      toast({ message: 'Editing a synced note needs a connection to the server. New notes can be written offline.', kind: 'warn' });
      return false;
    }
    if (v.state !== 'locked') return false;
    const device = v.lock?.device ?? 'another device';
    const ok = confirm(
      `“${v.label || 'Untitled'}” is being edited on ${device}.\n\nTake over? ${device} stops editing; changes it could not upload yet are kept there as a separate note.`,
    );
    if (!ok) return false;
    this.busy = true;
    const res = await engine.startEditing(id, true);
    this.busy = false;
    if (res === 'ok') {
      this.sync();
      this.view?.focus();
      return true;
    }
    if (res === 'offline') toast({ message: 'No connection to the server.', kind: 'warn' });
    return false;
  }

  private renameDialog(): HTMLDialogElement {
    return this.renderRoot.querySelector('#rename') as HTMLDialogElement;
  }

  private openRename(): void {
    const v = this.noteId ? engine.view(this.noteId) : undefined;
    if (!v) return;
    const input = this.renderRoot.querySelector('#rename input') as HTMLInputElement;
    input.value = v.title;
    input.placeholder = v.title ? '' : v.label || 'Untitled';
    this.renameDialog().showModal();
    input.select();
  }

  private saveRename(e: Event): void {
    e.preventDefault();
    const id = this.noteId;
    const title = (this.renderRoot.querySelector('#rename input') as HTMLInputElement).value.trim();
    this.renameDialog().close();
    if (!id || engine.view(id)?.title === title) return;
    if (engine.rename(id, title)) return;
    const v = engine.view(id);
    toast({
      message: !engine.online
        ? 'Renaming a synced note needs a connection to the server.'
        : `Cannot rename: being edited on ${v?.lock?.device ?? 'another device'}.`,
      kind: 'warn',
    });
  }

  private diffDialog(): HTMLDialogElement {
    return this.renderRoot.querySelector('#diff') as HTMLDialogElement;
  }

  /** Compares a conflicted copy with the note it was split off from. */
  async openDiff(): Promise<void> {
    this.diffOpen = true;
    await this.updateComplete;
    if (!this.diffDialog().open) this.diffDialog().showModal();
  }

  private async deleteNote(): Promise<void> {
    const id = this.noteId;
    const v = id ? engine.view(id) : undefined;
    if (!id || !v) return;
    if ((v.content.trim() || v.title.trim()) && !confirm(`Delete “${v.label || 'Untitled'}”?`)) return;
    this.busy = true;
    const res = await engine.remove(id);
    this.busy = false;
    if (res === 'ok') {
      this.dispatchEvent(new CustomEvent('yn-close', { bubbles: true, composed: true }));
    } else if (res === 'locked') {
      toast({ message: `Cannot delete: being edited on ${engine.view(id)?.lock?.device ?? 'another device'}.`, kind: 'warn' });
    } else if (res === 'offline') {
      toast({ message: 'Deleting a synced note needs a connection to the server.', kind: 'warn' });
    } else if (res === 'stale') {
      toast({ message: 'The note was changed in the meantime and was not deleted.', kind: 'warn' });
    }
  }

  // ---------------------------------------------------------------- render

  private status(v: NoteView) {
    const online = engine.online;
    switch (v.state) {
      case 'local':
        if (!v.content.trim() && !v.title.trim()) return html`<span class="chip">New note</span>`;
        return online
          ? html`<span class="chip accent">${icon('upload')}Uploading…</span>`
          : html`<span class="chip warn" title="Uploaded when the server is reachable">${icon('cloudOff')}Only on this device</span>`;
      case 'editing': {
        if (!online) {
          const s = Math.ceil((engine.leaseRemainingMs(v.id) ?? 0) / 1000);
          return html`<span class="chip warn" title="Without connection the note becomes read-only, so that nobody else can change it at the same time"
            >${icon('cloudOff')}Offline · read-only in ${s} s</span
          >`;
        }
        return html`<span class="chip good">${icon('edit')}${v.dirty ? 'Saving…' : 'Saved'}</span>`;
      }
      case 'locked':
        if (!online) return html`<span class="chip">${icon('cloudOff')}Offline · read only</span>`;
        return html`<span class="chip warn" title="Read-only while another device edits">${icon('lock')}Editing on ${v.lock?.device}</span>`;
      case 'synced':
        if (engine.isEditing(v.id)) return html`<span class="chip warn">${icon('cloudOff')}Offline · read-only until reconnected</span>`;
        if (v.dirty) return html`<span class="chip warn" title="Uploaded as soon as possible">${icon('upload')}Changes not uploaded yet</span>`;
        if (!online) return html`<span class="chip">${icon('cloudOff')}Offline · read only</span>`;
        return html`<span class="meta">Edited ${fmtAgo(v.updatedAt)}</span>`;
    }
  }

  private takeOverButton(v: NoteView) {
    if (v.state !== 'locked' || !engine.online) return nothing;
    return html`<button class="labelled" ?disabled=${this.busy} @click=${() => void this.takeOver()} title="Take over editing from ${v.lock?.device}">
      ${icon('lock')}<span class="label">Take over</span>
    </button>`;
  }

  private conflictBar(v: NoteView) {
    const other = v.conflictOf ? engine.view(v.conflictOf) : undefined;
    if (!other) return nothing;
    return html`<div class="conflict">
      <span class="grow">Conflicted copy of <b>${other.label || 'Untitled'}</b></span>
      <button @click=${this.openDiff}>${icon('diff')}Show diff</button>
    </div>`;
  }

  private diffLine(l: DiffLine) {
    const [from, to] = l.mark ?? [0, 0];
    // prettier-ignore
    const text = l.mark ? html`${l.text.slice(0, from)}<mark>${l.text.slice(from, to)}</mark>${l.text.slice(to)}` : l.text;
    return html`<div class="line ${l.type === '-' ? 'del' : l.type === '+' ? 'add' : ''}">
      <span class="sign">${l.type === '-' ? '−' : l.type}</span><span class="text">${text}</span>
    </div>`;
  }

  private renderDiff(v: NoteView | undefined) {
    if (!this.diffOpen || !v) return nothing;
    const other = v.conflictOf ? engine.view(v.conflictOf) : undefined;
    if (!other) return html`<div class="muted">The other version was deleted in the meantime.</div>`;
    const hunks = lineDiff(other.content, v.content);
    return html`<div class="diff" tabindex="0">
      <div class="files">
        ${this.diffLine({ type: '-', text: other.label || 'Untitled' })} ${this.diffLine({ type: '+', text: v.label || 'Untitled' })}
      </div>
      ${hunks.length ? nothing : html`<div class="same">The text is the same in both notes.</div>`}
      ${hunks.map((h) => html`<div class="hunk">${h.header}</div>${h.lines.map((l) => this.diffLine(l))}`)}
    </div>`;
  }

  render() {
    const v = this.noteId ? engine.view(this.noteId) : undefined;
    const state = this.view?.state;
    const editable = !!v?.editable;
    return html`
      ${v
        ? html`<div class="toolbar">
            ${this.narrow
              ? html`<button class="icon ghost" title="All notes" aria-label="All notes" @click=${() => this.dispatchEvent(new CustomEvent('yn-close', { bubbles: true, composed: true }))}>
                  ${icon('back')}
                </button>`
              : nothing}
            <div class="status">${this.status(v)}</div>
            ${editable || !this.narrow
              ? html`<button class="icon ghost" title="Undo (Ctrl+Z)" aria-label="Undo" @mousedown=${keepFocus} ?disabled=${!editable || !state || undoDepth(state) === 0} @click=${() => this.view && undo(this.view)}>
              ${icon('undo')}
            </button>
            <button class="icon ghost" title="Redo (Ctrl+Shift+Z)" aria-label="Redo" @mousedown=${keepFocus} ?disabled=${!editable || !state || redoDepth(state) === 0} @click=${() => this.view && redo(this.view)}>
              ${icon('redo')}
            </button>
                <span class="sep"></span>`
              : nothing}
            ${this.takeOverButton(v)}
            <button class="icon ghost" title="Rename" aria-label="Rename" ?disabled=${!editable} @click=${this.openRename}>${icon('rename')}</button>
            <button
              class="icon ghost danger"
              title="Delete"
              aria-label="Delete"
              ?disabled=${this.busy || (v.rev > 0 && !engine.online)}
              @click=${this.deleteNote}
            >
              ${icon('trash')}
            </button>
          </div>
          ${this.conflictBar(v)}`
        : nothing}
      <div class="sheet ${editable ? '' : 'readonly'}"><div class="cm-host"></div></div>
      <dialog id="rename">
        <h3>Rename</h3>
        <form class="fields" @submit=${this.saveRename}>
          <label class="field">
            <input type="text" aria-label="Title" maxlength="200" enterkeyhint="done" autocapitalize="sentences" />
            <span class="hint muted small">Also the file name. Leave empty to use the first line of the note.</span>
          </label>
          <div class="row">
            <span class="grow"></span>
            <button type="button" @click=${() => this.renameDialog().close()}>Cancel</button>
            <button type="submit" class="primary">Save</button>
          </div>
        </form>
      </dialog>
      <dialog id="diff" @close=${() => (this.diffOpen = false)}>
        <h3>Conflict</h3>
        ${this.renderDiff(v)}
        <div class="row">
          <span class="grow"></span>
          <button @click=${() => this.diffDialog().close()}>Close</button>
        </div>
      </dialog>
    `;
  }
}
customElements.define('yn-note-editor', YnNoteEditor);
