import { css, html, LitElement, nothing } from 'lit';
import { login, logout } from '../api.ts';
import { defaultDeviceName, deviceName, effectiveTheme, setDeviceName, setTheme, themePref, type ThemePref } from '../prefs.ts';
import { connection, engine } from '../state.ts';
import { fmtAgo, icon, shared, toast, type ToastDetail } from '../styles.ts';
import type { NoteView } from '../sync.ts';
import './note-editor.ts';
import type { YnNoteEditor } from './note-editor.ts';

const NARROW = '(max-width: 859px)';

function routeNoteId(): string | null {
  const m = /^#\/n\/([A-Za-z0-9_-]+)/.exec(location.hash);
  return m ? m[1] : null;
}

function matches(v: NoteView, words: string[]): boolean {
  const hay = v.content.toLowerCase();
  return words.every((w) => hay.includes(w));
}

export class YnApp extends LitElement {
  static styles = [
    shared,
    css`
      :host {
        --header-h: calc(56px + env(safe-area-inset-top));
        min-height: 100vh;
        min-height: 100dvh;
      }
      header {
        position: sticky;
        top: 0;
        z-index: 10;
        height: var(--header-h);
        background: color-mix(in srgb, var(--bg) 88%, transparent);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        border-bottom: 1px solid var(--border);
      }
      .bar {
        max-width: 1400px;
        height: 100%;
        margin: 0 auto;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: env(safe-area-inset-top) max(12px, env(safe-area-inset-right)) 0 max(16px, env(safe-area-inset-left));
      }
      .brand {
        display: flex;
        align-items: center;
        gap: 8px;
        font-weight: 650;
        font-size: 17px;
        color: inherit;
        text-decoration: none;
        margin-right: auto;
      }
      .brand img {
        width: 26px;
        height: 26px;
      }

      /* ---- layout */
      .layout {
        max-width: 1400px;
        margin: 0 auto;
        padding: 16px;
        display: grid;
        grid-template-columns: 340px minmax(0, 1fr);
        gap: 16px;
        align-items: start;
      }
      .sidebar {
        position: sticky;
        top: calc(var(--header-h) + 16px);
        max-height: calc(100dvh - var(--header-h) - 32px);
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      .main {
        min-height: calc(100dvh - var(--header-h) - 32px);
        display: flex;
        flex-direction: column;
      }
      .main > yn-note-editor {
        flex: 1;
      }
      :host([narrow]) .layout {
        display: block;
        padding: 0;
      }
      :host([narrow]) .sidebar {
        position: static;
        max-height: none;
        border: none;
        border-radius: 0;
        background: transparent;
      }
      :host([narrow]) .main {
        min-height: calc(100dvh - var(--header-h));
        border: none;
        border-radius: 0;
      }

      /* ---- note list */
      .listhead {
        display: flex;
        gap: 8px;
        padding: 12px;
        border-bottom: 1px solid var(--border);
      }
      :host([narrow]) .listhead {
        padding: 12px 16px 8px;
        border: none;
      }
      .search {
        position: relative;
        flex: 1;
      }
      .search svg {
        position: absolute;
        left: 10px;
        top: 50%;
        transform: translateY(-50%);
        width: 18px;
        height: 18px;
        color: var(--text-3);
        pointer-events: none;
      }
      .search input {
        padding-left: 36px;
      }
      .list {
        overflow-y: auto;
        padding: 6px;
        flex: 1;
        overscroll-behavior: contain;
      }
      :host([narrow]) .list {
        padding: 0 8px calc(96px + env(safe-area-inset-bottom));
      }
      .item {
        display: block;
        padding: 10px 12px;
        border-radius: 10px;
        color: inherit;
        text-decoration: none;
      }
      :host([narrow]) .item {
        padding: 12px;
        border-bottom: 1px solid var(--border);
        border-radius: 0;
      }
      .item:hover {
        background: var(--hover);
      }
      .item[aria-current='true'] {
        background: var(--accent-bg);
      }
      .item .top {
        display: flex;
        align-items: baseline;
        gap: 8px;
      }
      .item .title {
        flex: 1;
        min-width: 0;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .item .title.untitled {
        color: var(--text-2);
        font-style: italic;
        font-weight: 500;
      }
      .item .when {
        font-size: 12px;
        color: var(--text-2);
        white-space: nowrap;
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .item .when svg {
        width: 14px;
        height: 14px;
      }
      .when .warn {
        color: var(--warn-text);
      }
      .when .accent {
        color: var(--accent);
      }
      .item .excerpt {
        font-size: 13px;
        color: var(--text-2);
        margin-top: 2px;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }
      .emptylist {
        padding: 32px 16px;
        text-align: center;
        color: var(--text-2);
      }
      .placeholder {
        flex: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 14px;
        color: var(--text-2);
        padding: 48px 16px;
      }
      .placeholder > svg {
        width: 48px;
        height: 48px;
        stroke-width: 1.2;
        color: var(--text-3);
      }
      .fab {
        position: fixed;
        right: max(20px, env(safe-area-inset-right));
        bottom: calc(20px + env(safe-area-inset-bottom));
        z-index: 8;
        width: 58px;
        height: 58px;
        border-radius: 18px;
        box-shadow: 0 6px 20px rgb(0 0 0 / 0.25);
      }
      .fab svg {
        width: 26px;
        height: 26px;
        stroke-width: 2.2;
      }

      /* ---- login */
      .login {
        min-height: 100dvh;
        display: grid;
        place-items: center;
        padding: 16px;
      }
      .login form {
        width: min(360px, 100%);
        padding: 24px;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .login .brand {
        font-size: 22px;
        margin: 0 0 4px;
      }
      .login .brand img {
        width: 34px;
        height: 34px;
      }

      /* ---- dialog, toasts */
      dialog {
        border: 1px solid var(--border);
        border-radius: 16px;
        background: var(--surface);
        color: var(--text);
        padding: 20px;
        width: min(400px, calc(100vw - 32px));
      }
      dialog::backdrop {
        background: rgb(0 0 0 / 0.4);
      }
      dialog h3 {
        margin: 0 0 16px;
      }
      dialog .fields {
        display: flex;
        flex-direction: column;
        gap: 16px;
      }
      .seg {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        background: var(--chip-bg);
        border-radius: 10px;
        padding: 3px;
        gap: 3px;
      }
      .seg button {
        border: none;
        background: transparent;
        min-height: 34px;
        color: var(--text-2);
      }
      .seg button[aria-pressed='true'] {
        background: var(--surface);
        color: var(--text);
        box-shadow: 0 1px 3px rgb(0 0 0 / 0.15);
      }
      .hint {
        font-size: 12px;
        color: var(--text-2);
      }
      .toasts {
        position: fixed;
        left: 50%;
        transform: translateX(-50%);
        bottom: calc(16px + env(safe-area-inset-bottom));
        z-index: 20;
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: min(480px, calc(100vw - 32px));
      }
      :host([narrow]) .toasts.fabbed {
        bottom: calc(92px + env(safe-area-inset-bottom));
      }
      .toast {
        background: var(--text);
        color: var(--bg);
        border-radius: 10px;
        padding: 10px 14px;
        font-size: 14px;
        box-shadow: 0 4px 16px rgb(0 0 0 / 0.2);
        display: flex;
        align-items: center;
        gap: 12px;
      }
      .toast.warn {
        background: #8a5a00;
        color: #fff;
      }
      .toast.error {
        background: #b3261e;
        color: #fff;
      }
      .toast button {
        min-height: 32px;
        padding: 4px 10px;
        background: transparent;
        color: inherit;
        border-color: currentColor;
        font-weight: 600;
      }
      .toast .x {
        border: none;
        opacity: 0.7;
        padding: 4px 6px;
      }
    `,
  ];

  static properties = {
    noteId: { state: true },
    query: { state: true },
    narrow: { type: Boolean, reflect: true },
    ready: { state: true },
    toasts: { state: true },
    loginError: { state: true },
    loggingIn: { state: true },
  };
  declare noteId: string | null;
  declare query: string;
  declare narrow: boolean;
  declare ready: boolean;
  declare toasts: (ToastDetail & { id: number })[];
  declare loginError: string;
  declare loggingIn: boolean;

  private mq = window.matchMedia(NARROW);
  private unsub: (() => void)[] = [];

  constructor() {
    super();
    this.noteId = routeNoteId();
    this.query = '';
    this.narrow = this.mq.matches;
    this.ready = false;
    this.toasts = [];
    this.loginError = '';
    this.loggingIn = false;
  }

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('hashchange', this.onHash);
    window.addEventListener('yn-toast', this.onToast as EventListener);
    window.addEventListener('yn-theme', this.rerender);
    this.mq.addEventListener('change', this.onMq);
    this.addEventListener('yn-close', this.closeNote);
    this.unsub.push(engine.subscribe(() => this.onEngine()));
    this.unsub.push(
      engine.onNotice((n) =>
        toast({
          message: n.message,
          kind: n.kind,
          action: n.noteId ? { label: 'Open', run: () => this.go(n.noteId!) } : undefined,
        }),
      ),
    );
    void engine.init().then(() => {
      this.ready = true;
      this.onHash();
      connection.start();
    });
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('hashchange', this.onHash);
    window.removeEventListener('yn-toast', this.onToast as EventListener);
    window.removeEventListener('yn-theme', this.rerender);
    this.mq.removeEventListener('change', this.onMq);
    for (const u of this.unsub) u();
    connection.stop();
  }

  private rerender = () => this.requestUpdate();
  private onMq = () => (this.narrow = this.mq.matches);

  private onHash = () => {
    let id = routeNoteId();
    if (id && this.ready && !engine.has(id)) {
      id = null;
      history.replaceState(null, '', '#/');
    }
    this.noteId = id;
    if (this.ready) engine.open(id);
  };

  private onEngine(): void {
    // the open note was deleted (here or elsewhere)
    if (this.ready && this.noteId && !engine.has(this.noteId)) {
      this.noteId = null;
      engine.open(null);
      history.replaceState(null, '', '#/');
    }
    this.requestUpdate();
  }

  private go(id: string | null): void {
    location.hash = id ? `#/n/${id}` : '#/';
  }

  private closeNote = () => {
    if (this.narrow && history.length > 1 && this.noteId) history.back();
    else this.go(null);
  };

  private newNote(): void {
    const id = engine.create();
    // switch right away instead of waiting for the (asynchronous) hashchange
    this.noteId = id;
    engine.open(id);
    this.go(id);
    this.updateComplete.then(() => (this.renderRoot.querySelector('yn-note-editor') as YnNoteEditor | null)?.focusEditor());
  }

  private onToast = (e: CustomEvent<ToastDetail>) => {
    const id = Date.now() + Math.random();
    this.toasts = [...this.toasts.slice(-3), { ...e.detail, id }];
    const ms = e.detail.action ? 12_000 : e.detail.kind === 'error' || e.detail.kind === 'warn' ? 7000 : 3500;
    window.setTimeout(() => this.dismiss(id), ms);
  };

  private dismiss(id: number): void {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }

  // ---------------------------------------------------------------- login / settings

  private async submitLogin(e: Event): Promise<void> {
    e.preventDefault();
    const input = this.renderRoot.querySelector('#pw') as HTMLInputElement;
    this.loggingIn = true;
    try {
      await login(input.value);
      this.loginError = '';
      engine.setAuthRequired(false);
      connection.reconnect();
    } catch (err) {
      this.loginError = (err as Error).message;
    } finally {
      this.loggingIn = false;
    }
  }

  private openSettings(): void {
    (this.renderRoot.querySelector('#settings') as HTMLDialogElement).showModal();
  }

  private async doLogout(): Promise<void> {
    const pending = engine.pendingCount();
    const msg = pending
      ? `${pending} note(s) have changes that are not on the server yet. Logging out deletes them from this device.\n\nLog out anyway?`
      : 'Log out? The notes are removed from this device (they stay on the server).';
    if (!confirm(msg)) return;
    try {
      await logout();
    } catch {
      toast({ message: 'Logging out needs a connection to the server.', kind: 'warn' });
      return;
    }
    (this.renderRoot.querySelector('#settings') as HTMLDialogElement).close();
    connection.stop();
    engine.open(null);
    await engine.clear();
    engine.setAuthRequired(true);
    this.go(null);
    connection.start();
  }

  private toggleTheme(): void {
    setTheme(effectiveTheme() === 'dark' ? 'light' : 'dark');
  }

  // ---------------------------------------------------------------- render

  private renderLogin() {
    return html`<div class="login">
      <form class="card" @submit=${this.submitLogin}>
        <div class="brand"><img src="./favicon.svg" alt="" />Yanotes</div>
        <input id="pw" type="password" autocomplete="current-password" placeholder="Password" aria-label="Password" required autofocus />
        ${this.loginError ? html`<div class="error">${this.loginError}</div>` : nothing}
        <button type="submit" class="primary" ?disabled=${this.loggingIn}>Log in</button>
      </form>
    </div>`;
  }

  private renderItem(v: NoteView) {
    let badge = nothing as unknown;
    if (v.state === 'local' && v.content.trim()) badge = html`<span class="warn" title="Not uploaded yet">${icon('cloudOff')}</span>`;
    else if (v.state === 'editing') badge = html`<span class="accent" title="Editing here">${icon('edit')}</span>`;
    else if (v.state === 'locked') badge = html`<span class="warn" title="Editing on ${v.lock?.device}">${icon('lock')}</span>`;
    else if (v.dirty) badge = html`<span class="warn" title="Changes not uploaded yet">${icon('upload')}</span>`;
    return html`<a class="item" href="#/n/${v.id}" aria-current=${v.id === this.noteId ? 'true' : 'false'}>
      <div class="top">
        <span class="title ${v.title ? '' : 'untitled'}">${v.title || 'Untitled'}</span>
        <span class="when">${badge}${fmtAgo(v.updatedAt)}</span>
      </div>
      ${v.excerpt ? html`<div class="excerpt">${v.excerpt}</div>` : nothing}
    </a>`;
  }

  private renderList() {
    const words = this.query.toLowerCase().split(/\s+/).filter(Boolean);
    const all = engine.list().filter((v) => v.content.trim() || v.id === this.noteId);
    const notes = words.length ? all.filter((v) => matches(v, words)) : all;
    return html`<aside class="sidebar card">
      <div class="listhead">
        <label class="search">
          ${icon('search')}
          <input type="search" placeholder="Search" aria-label="Search notes" .value=${this.query} @input=${(e: Event) => (this.query = (e.target as HTMLInputElement).value)} />
        </label>
        ${this.narrow ? nothing : html`<button class="primary" @click=${this.newNote} title="New note">${icon('plus')}New</button>`}
      </div>
      <nav class="list" aria-label="Notes">
        ${notes.map((v) => this.renderItem(v))}
        ${notes.length === 0
          ? html`<div class="emptylist">${words.length ? 'No matching notes.' : this.ready ? 'No notes yet.' : ''}</div>`
          : nothing}
      </nav>
    </aside>`;
  }

  private renderMain() {
    if (this.noteId && engine.has(this.noteId)) {
      return html`<section class="main card"><yn-note-editor .noteId=${this.noteId} ?narrow=${this.narrow}></yn-note-editor></section>`;
    }
    return html`<section class="main card">
      <div class="placeholder">
        ${icon('note')}
        <div>Select a note or create a new one.</div>
        <button class="primary" @click=${this.newNote}>${icon('plus')}New note</button>
      </div>
    </section>`;
  }

  private renderSettings() {
    const pref = themePref();
    const seg = (p: ThemePref, label: string) =>
      html`<button type="button" aria-pressed=${pref === p ? 'true' : 'false'} @click=${() => setTheme(p)}>${label}</button>`;
    const count = engine.list().filter((v) => v.content.trim()).length;
    const pending = engine.pendingCount();
    return html`<dialog id="settings">
      <h3>Settings</h3>
      <div class="fields">
        <div class="field">
          <div class="small muted" style="margin-bottom:6px">Theme</div>
          <div class="seg">${seg('system', 'System')}${seg('light', 'Light')}${seg('dark', 'Dark')}</div>
        </div>
        <label class="field">
          Device name
          <input .value=${deviceName() === defaultDeviceName() ? '' : deviceName()} placeholder=${defaultDeviceName()} maxlength="60"
            @change=${(e: Event) => setDeviceName((e.target as HTMLInputElement).value)} />
          <span class="hint">Shown on your other devices while you edit a note here.</span>
        </label>
        <div class="hint">
          ${count} note${count === 1 ? '' : 's'} on this device${pending ? `, ${pending} not uploaded yet` : ''} ·
          ${engine.online ? 'connected' : 'offline'}${engine.serverVersion ? ` · Yanotes ${engine.serverVersion}` : ''}
        </div>
        <div class="row">
          <button class="danger" @click=${this.doLogout}>${icon('logout')}Log out</button>
          <span class="grow"></span>
          <button @click=${() => (this.renderRoot.querySelector('#settings') as HTMLDialogElement).close()}>Close</button>
        </div>
      </div>
    </dialog>`;
  }

  render() {
    const toasts = html`<div class="toasts ${this.narrow && !this.noteId ? 'fabbed' : ''}" aria-live="polite">
      ${this.toasts.map(
        (t) => html`<div class="toast ${t.kind ?? 'info'}">
          <span class="grow">${t.message}</span>
          ${t.action ? html`<button @click=${() => (this.dismiss(t.id), t.action!.run())}>${t.action.label}</button>` : nothing}
          <button class="x" aria-label="Dismiss" @click=${() => this.dismiss(t.id)}>✕</button>
        </div>`,
      )}
    </div>`;
    if (engine.authRequired) return html`${this.renderLogin()}${toasts}`;

    const dark = effectiveTheme() === 'dark';
    const pending = engine.pendingCount();
    const showList = !this.narrow || !this.noteId;
    const showMain = !this.narrow || !!this.noteId;
    return html`
      <header>
        <div class="bar">
          <a class="brand" href="#/"><img src="./favicon.svg" alt="" />Yanotes</a>
          ${!engine.online && this.ready
            ? html`<span class="chip warn" title="New notes can be written offline. Notes from the server are read-only until the connection is back."
                >${icon('cloudOff')}Offline${pending ? ` · ${pending} pending` : ''}</span
              >`
            : nothing}
          <button class="icon ghost" title=${dark ? 'Light mode' : 'Dark mode'} aria-label=${dark ? 'Light mode' : 'Dark mode'} @click=${this.toggleTheme}>
            ${icon(dark ? 'sun' : 'moon')}
          </button>
          <button class="icon ghost" title="Settings" aria-label="Settings" @click=${this.openSettings}>${icon('settings')}</button>
        </div>
      </header>
      <div class="layout">${showList ? this.renderList() : nothing} ${showMain ? this.renderMain() : nothing}</div>
      ${this.narrow && !this.noteId
        ? html`<button class="primary fab" title="New note" aria-label="New note" @click=${this.newNote}>${icon('plus')}</button>`
        : nothing}
      ${this.renderSettings()} ${toasts}
    `;
  }
}
customElements.define('yn-app', YnApp);
