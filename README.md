# Milaclone

A self-hosted, Milanote-style visual board for notes, tasks, links, images and
nested boards. It's a small Node.js app, and everything lives in one SQLite
file you own.

![A board with a column, notes joined by lines, a nested to-do list, colour swatches, a table, a document, a video and an audio clip](docs/screenshots/board-light.png)

## Features

- **Infinite canvas.** Pan, zoom, drag-select, snap to grid, plus undo (⌘Z).
- **Card types:**
  - rich-text notes and full-screen documents
  - to-do lists with nesting, drag-to-reorder, due dates and tags
  - links, with YouTube, Vimeo and Spotify embeds
  - images and files
  - columns that collapse
  - nested boards with colours and icons, and shortcuts to them
  - comments, colour swatches, simple tables and freehand sketches
- **Lines and arrows** between cards, with labels and dashed styles.
- **Organising:** labels with a board filter, templates, and search across
  every board with ⌘K.
- **Trash and undo:** deleting moves a card to Trash, so it can always be
  restored.
- **Export.** Markdown includes each board it finds once, even when several
  board cards link to it. You can also download a full database backup.
- **Mobile layout,** including [Quick notes](#quick-notes-every-to-do-list-in-one-place),
  a task view of every to-do list.
- **Dark mode** that follows your system setting.

|                   Dark mode                   |                          Mobile                          |                      Quick notes                       |
| :-------------------------------------------: | :------------------------------------------------------: | :----------------------------------------------------: |
| ![Dark mode](docs/screenshots/board-dark.png) | ![A board on a phone](docs/screenshots/mobile-board.png) | ![Quick notes](docs/screenshots/mobile-quicknotes.png) |

## Quick notes: every to-do list in one place

Quick notes turns all your to-do cards into a task app. Every to-do card on
every board, however deep it's nested, shows up here as a list. It's the same
data, not a copy: tick a task on your phone and it's ticked on the board.

|                              Overview                              |                     A list                      |                        A task                        |
| :----------------------------------------------------------------: | :---------------------------------------------: | :--------------------------------------------------: |
| ![Smart views and lists](docs/screenshots/quicknotes-overview.png) | ![A list](docs/screenshots/quicknotes-list.png) | ![Task detail](docs/screenshots/quicknotes-task.png) |

- **Smart views.** _Today_, _Starred_ and _All_ show open tasks across lists.
  _Completed_ shows finished tasks. Each task names the list it came from,
  and the newest tasks appear first.
- **One list at a time.** Tap a list to see only its tasks. Finished tasks fold
  into a _Completed_ group you can collapse, and **Add a task** stays at the
  bottom of the screen. Stale tasks are hidden from list views, counts and
  smart views. You can still find them in search or on the board.
- **Task details.** Each task can have a star, a due date, tags and a note
  (with bullets, numbering, bold, italic and underline).
- **Tags and search.** Search matches task text and notes. Tap a tag chip to
  see every task with that tag, across all your lists. Turn on _Tag filters_
  in the overview's **···** menu to narrow the lists to those with a tagged
  task.
- **Back to the board.** A list's **···** menu has _Show on board_, which opens
  the board the card lives on. It also has _Rename list_ and _Delete list_.
  Delete can be undone.
- **On the board too.** Due dates and tags you set in Quick notes show up on
  the to-do card. Edits made on two devices at once are merged task by task,
  so neither one overwrites the other.

|                          Today                           |                          Search by tag                           |
| :------------------------------------------------------: | :--------------------------------------------------------------: |
| ![The Today view](docs/screenshots/quicknotes-today.png) | ![Tasks tagged #errands](docs/screenshots/quicknotes-search.png) |

**Opening it:** on a phone, tap **Quick notes** in the bottom bar. On a
computer, click the phone icon in the top bar. Quick notes opens as a panel
next to your board, so you can see a list and its card side by side:

![Quick notes open next to the board on a computer](docs/screenshots/quicknotes-desktop.png)

To make a new list, tap **+** in Quick notes and pick _Todo list_, or add a
to-do card to any board.
The **···** menu on the overview can hide the smart views.

## Run it

You need Node.js 18 or newer. If you use [Claude Code](https://claude.com/claude-code),
run `/setup` in this folder and it walks you through the steps below.

```bash
npm install
npm start          # http://localhost:4321
```

Or with Docker:

```bash
docker compose up -d --build
```

The Compose file also runs a Tailscale sidecar that serves the app over HTTPS
on your tailnet. Put `TS_AUTHKEY=…` in `.env` first. For setup, deploys and
running without Docker, see [docs/self-hosting.md](docs/self-hosting.md).

## Put it on your phone

Milaclone works as a home-screen app. Your computer runs the server and your
phone connects to it, so the computer has to be on and reachable from the
phone.

**On the same Wi-Fi as the computer running `npm start`:**

1. Find the computer's local IP address:
   - macOS: `ipconfig getifaddr en0`
   - Linux: `hostname -I`
   - Windows: `ipconfig` (the "IPv4 Address" line)
2. On your phone, open `http://<that-address>:4321`, for example
   `http://192.168.1.20:4321`. If the page doesn't load, allow incoming
   connections for Node in the computer's firewall. macOS asks you about this
   the first time.
3. Add it to the home screen:
   - **iPhone/iPad (Safari):** tap Share → **Add to Home Screen**. It opens
     fullscreen with its own icon, like any other app.
   - **Android (Chrome):** tap ⋮ → **Add to Home screen**. Over plain
     `http://` Chrome adds a shortcut that opens in the browser. For a full
     app install, serve it over HTTPS (see below).
4. Open it and tap **Quick notes** in the bottom bar.

**From anywhere, over HTTPS:** put the app on your
[Tailscale](https://tailscale.com) tailnet. The Docker setup does this for you,
or run `sudo tailscale serve --bg 4321` next to `npm start`. Then open
`https://<machine>.<your-tailnet>.ts.net` on the phone and add it to the home
screen as above. See the [Tailscale setup guide](docs/self-hosting.md#access-over-tailscale).

> [!NOTE]
> Milaclone has no login. Anyone who can reach the address can read and edit
> your boards, so only open it up on networks you trust. The Docker setup
> listens on `127.0.0.1` only, so the Wi-Fi steps above apply to `npm start`.
> With Docker, use Tailscale instead.
>
> The one exception is the [task API](docs/task-api.md) (`/api/tasks`), which
> needs a bearer token because it is built for other programs to call.

## When the connection drops

After an online visit over HTTPS, the app can open offline and show
previously loaded boards and Quick notes lists. Boards, Quick notes and Focus
show an **Offline** banner until Milaclone reaches the server again. Keep the
tab open so queued edits on boards and in Quick notes can retry.

## Add tasks from outside the app

`POST /api/tasks` adds a to-do from a script, a shortcut or another program.
Set `TASK_API_TOKEN` in `.env` (`openssl rand -hex 32`) first; without it the
API stays switched off. New tasks land in an **Inbox** list on Home, which the
server creates the first time it needs one.

```bash
curl -sS https://mila.your-tailnet.ts.net/api/tasks \
  -H "Authorization: Bearer $TASK_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"Buy printer ink","tags":["errands"],"dueDate":"2026-12-01"}'
```

Listing, marking done and every field are in [docs/task-api.md](docs/task-api.md).

## Optional add-ons

Add-ons live in `addons/` and stay switched off unless you enable them; the
board works the same without them.

- **Voice capture** ([addons/voice](addons/voice/README.md)): speak a note on
  your phone or to an Echo and the to-dos in it land in your Inbox. Uses
  third-party services (Deepgram for speech-to-text, an LLM provider, and
  Cloudflare for the Alexa skill, or Home Assistant for the private Alexa
  route), so read its page before turning it on.
- **Board agents** ([addons/agent](addons/agent/README.md), with
  [addons/mcp](addons/mcp/README.md)): an agent card on a board answers
  `@agent` comments and chats on a page next to the board, reading and, if you
  let it, writing cards. Sends that board's content to the model provider on
  the card, so read its page before turning it on. The MCP server alone also
  lets Claude Code and Claude Desktop use your boards.

## Your data

| What    | Where                                                       |
| ------- | ----------------------------------------------------------- |
| Boards  | `data/board.db` (SQLite, or the `milaclone_data` volume)    |
| Uploads | `public/uploads/` (or the `milaclone_uploads` volume)       |
| Backup  | **Export → Download database backup**, or `GET /api/backup` |

You can set these environment variables: `PORT` (default 4321), `HOST`
(default `0.0.0.0`), `DATA_DIR` (default `./data`), and for the task API
`TASK_API_TOKEN` (unset = off) and `TASK_TZ` (default `UTC`).
`.env.example` lists them.

## Development

```bash
npm test             # backend tests (80% coverage floor)
npm run test:ui      # front-end unit tests (Vitest)
npm run test:e2e     # Playwright (run `npx playwright install` once first)
npm run lint && npm run format
npm run deadcode     # unused files, exports and dependencies (knip)
cd addons/voice/pipeline && pip install -r requirements-dev.txt && python -m pytest   # voice add-on
```

`npm test` requires a Unix-style `ps` on your `PATH` for the [server boot test](test/boot.test.js).

The backend is Express with `better-sqlite3`. The frontend is vanilla ES modules
with no framework, and the only build step is the rich-text editor, which the
server bundles at boot. [CLAUDE.md](CLAUDE.md) explains the architecture.

Want to help? Read [CONTRIBUTING.md](CONTRIBUTING.md) first, including its
rules for AI-assisted contributions. Security problems: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)

Milaclone is an independent project. It isn't affiliated with or endorsed by
Milanote. Milanote is a trademark of its owner and is named here only for
comparison.
