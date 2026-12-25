# Yanotes

![ui](./ui.png)

*Yet another notes app*: a plain collection of markdown files on your server, edited from phone and PC, usable
offline, and built so that sync conflicts do not happen.

- **Markdown, formatted where you write it**: no separate preview. Headings are big, **bold** is bold, task lists
  have real checkboxes, links are clickable. The syntax characters (`#`, `**`, link URLs, …) are only shown on the
  line you are editing.
- **Plain files**: every note is a `.md` file named after its title, in `data/notes`. Files you add, change,
  rename or delete there directly are picked up within a few seconds.
- **Offline first**: all notes are stored on each device. New notes can be written without a connection and are
  uploaded later.
- **No conflicts**: a note that is on the server can only be edited by one device at a time (see below).
- Autosave, undo/redo, search, light and dark mode, phone and desktop layout, installable as an app (PWA).

## Running

```bash
cp .env.example .env          # set YANOTES_PASSWORD
docker compose up -d --build
```

Then open `http://<host>:8080` and log in. The password is required for any access. Logging in once per device is
enough (the session cookie lasts 400 days); changing the password logs out all devices.

| Environment        | Default         | Meaning                                                           |
| ------------------ | --------------- | ----------------------------------------------------------------- |
| `YANOTES_PASSWORD` | –               | **Required.** Read from `.env` (compose `env_file`, or by the server itself when run locally) |
| `DATA_DIR`         | `/data`         | `notes/` (markdown files), `trash/` (deleted notes), `state.json` |
| `PORT`             | `8080`          |                                                                   |
| `SCAN_INTERVAL_S`  | `5`             | How often the notes directory is checked for external changes; `0` disables it |
| `LOG_LEVEL`        | `info`          | `debug`, `info`, `warn`, `error`                                  |

The container fixes the ownership of the data directory on start and then runs as the unprivileged `node` user
(uid 1000).

**Meant for your home network only.** The single shared password and the simple session handling are fine behind
your router, but Yanotes is not hardened to be exposed to the internet.

**HTTPS for offline use**: browsers only allow the offline app shell (service worker) on HTTPS or `localhost`.
Over plain `http://` in the LAN everything works while the server is reachable, and notes are still kept on the
device, but the page itself cannot be opened without the server. Put a reverse proxy with a certificate in front,
e.g. Caddy with `tls internal`, and trust its CA on your devices. Yanotes also works below a sub-path.

With HTTPS, the app starts from the copy stored on the device without waiting for the network. After an update of
Yanotes, the first start still shows the previous version and downloads the new one in the background; it is used
from the next start on.

## Using it

- **+ / New** creates a note. Without a title it is listed, and its file named, after its first line.
  **Rename** (the **T** button in the toolbar) gives it a title of its own, which is also the file name; the text stays as it is.
- Just start typing: the first change to a synced note takes its lock. The lock is handed back when you leave the
  note, close the page, or after a minute without input.
- While you edit, other devices show *Editing on <device>* and stay read-only, but they see your changes live.
  **Take over** there takes the lock away from you, for example when the other device was left somewhere.
- Changes are saved automatically. Undo/redo are in the toolbar (`Ctrl+Z` / `Ctrl+Shift+Z`).
- A click (tap) opens a link. On the line with the cursor, where the markdown is shown for editing, `Ctrl`/`Cmd`
  + click does.
- Settings (gear icon): theme, the device name others see, log out.

## How sync avoids conflicts

Conflicts are prevented rather than resolved:

1. **Notes that were never uploaded** exist on one device only, so they can always be edited, also offline.
2. **Notes on the server can only be edited while holding their lock.** The first change takes it, which needs
   the server, so synced notes are read-only offline. If two devices start typing at the very same moment, one
   gets the lock and the other keeps what it typed as a conflicted copy (see below).
3. **Locks are leases.** The editing device renews its lock every 15 s. If it disappears (tab closed, phone
   asleep, network gone, browser crashed), the server releases the lock after **60 s** without renewal. A device
   also hands its lock back after **1 minute without input**, so a forgotten tab does not block your phone.
4. **The editing device stops a few seconds before the server would release the lock.** If the connection drops
   while you type, you can keep typing for up to ~55 s (the toolbar counts down). Once the connection is back,
   the lock is renewed and the text is uploaded. If the lease runs out, the note becomes read-only and the typed
   text waits on the device.
5. **Every upload names the revision it is based on.** The server rejects it if the note changed in the meantime
   or another device holds the lock, so nothing is ever silently overwritten.

That leaves two rare cases in which changes cannot be applied: a device lost its connection with changes that
had not been uploaded yet *and* another device then edited the note (after the 60 s), or someone used **Take
over** on a note another device was editing. Yanotes never merges and never drops text. The changes that could not
be uploaded are kept as a separate note titled *"… (conflicted copy, device, time)"*, and you get a message with a
**Show diff** button. It compares the two versions like `git diff` (`−` the note as it is now, `+` your version).
The copy keeps that button for later, on the device where the conflict happened, as long as the original note
exists. If the other device only took the lock and changed nothing, the waiting changes are simply uploaded
when the lock is free.

Other details:
- A page that is closed hands back its lock (and its last changes) right away.
- Locks are held in memory. After a server restart, editing devices re-acquire them automatically.
- Each browser tab counts as its own device. Two tabs cannot edit the same synced note at the same time.
- Deleting a synced note also needs the lock to be free. Deleted files are moved to `data/trash`.
- Editing a file directly on the server counts as a new revision. A device that edited the same note
  at the same time gets a conflicted copy.

## Development

Requires Node ≥ 24 (the server runs TypeScript directly).

```bash
npm install
cp .env.example .env
npm run dev           # server on :8080 (with --watch) + Vite dev server on :5173 (proxies /api)
npm test              # vitest: server rules, sync scenarios (two clients against a real server), editor
npm run typecheck
npm run build         # web UI → dist/web, served by the server
npm start             # production server
```

| Path | |
| --- | --- |
| `shared/` | Types and pure helpers used by both sides (titles, file names, conflicted copies) |
| `server/repo.ts` | Markdown files + `state.json` (ids, revisions), detection of external changes |
| `server/locks.ts` | Lease-based locks |
| `server/service.ts` | The sync rules |
| `server/http.ts` | REST API, login, Server-Sent Events, static files |
| `web/src/sync.ts` | Client sync engine (offline storage, locks, uploads, conflicted copies), independent of the UI |
| `web/src/components/` | Lit components; `editor/` holds the CodeMirror setup and live preview |

Tech: TypeScript, Node.js + Fastify, Lit, CodeMirror 6, IndexedDB (`idb`), Vite, Vitest.

## License

[Mozilla Public License 2.0](LICENSE)
