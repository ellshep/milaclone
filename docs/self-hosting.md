# Self-hosting

How to run milaclone on a server, put it on your tailnet, and deploy updates.

## Run it with Docker

Its own Compose project, resource
capped, bound to loopback only, published to the tailnet by a Tailscale
sidecar. Two services come up — `app` (the Node server) and `tailscale` (its
own tailnet node).

The sidecar needs an auth key, so create a `.env` next to `docker-compose.yml`
first (it's gitignored):

```bash
echo 'TS_AUTHKEY=tskey-auth-…' > .env
```

Generate the key at
[login.tailscale.com/admin/settings/keys](https://login.tailscale.com/admin/settings/keys).
A reusable key is easiest; the node's state lives in the `milaclone_ts_state`
volume, so it won't need to re-authenticate on restart. Then:

```bash
docker compose up -d --build
```

The app itself listens on `127.0.0.1:8182` only — not on the LAN, not directly
on the tailnet. The sidecar is what puts it
on the tailnet, over HTTPS, at <https://mila.your-tailnet.ts.net> — see
[Access over Tailscale](#access-over-tailscale) below. On iPhone, Share → Add
to Home Screen gives it an app icon that opens fullscreen.

Data lives in three named volumes, so `docker compose down` keeps it:

| Volume               | Mounted at            | Holds                       |
| -------------------- | --------------------- | --------------------------- |
| `milaclone_data`     | `/data`               | `board.db` (SQLite)         |
| `milaclone_uploads`  | `/app/public/uploads` | uploaded images/files       |
| `milaclone_ts_state` | `/var/lib/tailscale`  | the sidecar's node identity |

Download a consistent board snapshot while the app is running with:

```bash
mkdir -p backups && backup_dir=$(mktemp -d backups/board-backup.XXXXXX) &&
  curl --fail --show-error http://localhost:8182/api/backup -o "$backup_dir/board.db" &&
  test "$(sqlite3 "file:$backup_dir/board.db?immutable=1" 'PRAGMA quick_check;')" = ok &&
  printf 'Verified backup: %s/board.db\n' "$backup_dir"
```

Each backup gets a new directory under `backups/`, which Git ignores. This keeps
board data out of commits and leaves earlier snapshots untouched.
Install `sqlite3` on the host to verify the download. Do not use it unless the
command prints `Verified backup`. Use the backup endpoint instead of copying
the live database file, which can omit committed writes in the write-ahead log.

To ship a new version, see [Deploying to the server](#deploying-to-the-server).
`docker compose down -v` wipes the volumes and resets to a blank canvas — it
also drops the tailnet node identity, so the next start re-authenticates.

## Access over Tailscale

### With Docker: the Tailscale sidecar

The Compose stack runs a `tailscale` service alongside the app. It joins your
tailnet as **its own node** — not as a path on the host's node — so the board
gets a clean URL of its own with `/` as the root:

```
https://mila.your-tailnet.ts.net
```

That matters because the app serves absolute paths (`/style.css`, `/uploads/*`),
which break under a path-prefixed proxy.

How the pieces fit:

| Piece                  | Where                           | Does what                                    |
| ---------------------- | ------------------------------- | -------------------------------------------- |
| `TS_AUTHKEY`           | `.env` (gitignored)             | Authenticates the node on first start        |
| `TS_HOSTNAME=mila`     | `docker-compose.yml`            | Names the node → `mila.your-tailnet.ts.net`  |
| `tailscale/serve.json` | its folder mounted at `/config` | Terminates HTTPS, proxies `/` → `app:4321`   |
| `milaclone_ts_state`   | volume at `/var/lib/tailscale`  | Remembers the node so restarts don't re-auth |

The Serve config uses `${TS_CERT_DOMAIN}`, which the container substitutes at
startup, so it works on any tailnet without editing. Tailscale provisions the
TLS certificate itself. To change the hostname, edit `TS_HOSTNAME` and run
`docker compose up -d` — the node is renamed on next start. An edit to
`serve.json` (or a deploy that changes it) applies within seconds, with no
restart: Compose mounts the whole `tailscale/` folder, which Tailscale watches.

Checking and troubleshooting:

```bash
docker compose logs tailscale                      # auth + serve errors show here
docker compose exec tailscale tailscale status     # is the node up?
docker compose exec tailscale tailscale serve status  # is / proxied to app:4321?
```

If `docker compose up` fails immediately with `set TS_AUTHKEY in .env`, the
`.env` file is missing or empty. If the node appears on the tailnet but the URL
returns nothing, the Serve config didn't load — check that `tailscale/serve.json`
exists and is valid JSON.

Traffic reaches the app over the private Compose network, so the app's
`127.0.0.1:8182` binding stays loopback-only and is never exposed.

### Without Docker: `tailscale serve` on the host

Running `npm start` directly, the server binds to `0.0.0.0`, so once the box is
on your tailnet it's reachable at `http://my-server.your-tailnet.ts.net:4321`
(`tailscale ip -4` or the MagicDNS name). For a clean HTTPS URL instead of
`:4321`:

```bash
sudo tailscale serve --bg 4321
```

That proxies `https://my-server.your-tailnet.ts.net` to the app on the host's
own tailnet node. `tailscale serve status` shows the mapping and
`sudo tailscale serve --bg off` stops it. Don't combine this with the sidecar —
pick one or the other.

## Deploying to the server

The server runs from a git checkout, so deploying is: move the checkout to the
commit you want, then rebuild the image. Code is baked into the image at build
time, so `docker compose restart` alone will **not** pick up changes.

Follow [Roll back](#roll-back) before deploying older code, including through
a revert. When upgrading across [R6](focus-redesign.md#decisions), stop
Compose watch before switching revisions. If the `voice` profile is active,
follow [Upgrade move history with voice enabled](#upgrade-move-history-with-voice-enabled).
Otherwise, resume watch after rebuilding `app`.

Deploy the latest `main` with the script:

```bash
scripts/deploy.sh          # does nothing when the running app is already origin/main
scripts/deploy.sh --force  # rebuild and restart anyway
```

It refuses to run off `main` or with uncommitted changes, fast-forwards to
`origin/main`, and skips the rest only when the commit it last deployed (kept
in the gitignored `.deployed`) is that commit and the app is answering. So
running `git pull` yourself first doesn't stop it rebuilding. Otherwise it saves a database snapshot to `backups/` (newest 10 kept;
uploads aren't included), rebuilds, and waits for the app to answer on
`127.0.0.1:8182` — printing the app's logs if it doesn't.

Or by hand:

```bash
cd ~/milaclone                  # wherever the checkout lives
git fetch origin
git checkout main
git pull --ff-only
docker compose up -d --build
```

Deploy a feature branch instead (e.g. to try a PR on the real device):

```bash
git fetch origin
git switch -c my-branch origin/my-branch   # first time for that branch
# git switch my-branch && git pull --ff-only   # every time after
docker compose up -d --build
```

If `git checkout` refuses because the working tree is dirty — usually an edit
made directly on the server — either keep it with `git stash` (then
`git stash pop` later) or discard it with `git checkout -- .`.

Verify it came up:

```bash
docker compose ps                    # app + tailscale both "running"
curl -s localhost:8182/api/health    # {"ok":true}
docker compose logs -f app           # ctrl-C to stop following
```

### Upgrade move history with voice enabled

The ranker uses the app's move history to select filing candidates. Keep the
old ranker from running against the upgraded app:

1. If you deploy automatically, stop `milaclone-deploy.timer` before the
   upgrade lands on `main`. Wait for any active `milaclone-deploy.service`
   to finish and check that no deploy job is pending.
2. Stop Compose watch and `docker compose stop ranker` before switching
   revisions. Keep the `voice` profile active for the full rebuild.
3. Run `scripts/deploy.sh` for `main`, or check out the target revision and run
   `docker compose up -d --build`. Confirm the app is healthy and `ranker`
   restarted from the same revision before resuming automatic deploys or watch.

### Roll back

Crossing a database format change requires a snapshot compatible with the
version you are starting. This applies to the
[F1 task status upgrade](focus-redesign.md#f1--one-status-field) and
[R6 move history](focus-redesign.md#decisions). If there is no compatible
snapshot, keep running the newer app.

On first startup with R6, the app converts the flat move fields in live and
trashed to-do lists. Older imports could also carry a `moved` field that the
old app did not recognize as move history. The upgrade discards that field
from live data and uses only the flat fields for history. Before rewriting
any lists, the app takes a consistent `board.pre-moves-*.db` snapshot in the
data directory (`/data` in Docker), including the original imported fields.
If no lists need changes, startup skips the snapshot. The app records the
upgrade in the database so later restarts leave new move records alone. Use
an earlier backup if the R6 snapshot is too recent for the version you are
restoring.

1. Pause automatic deploys and wait for any active deploy to finish. With
   systemd, stop `milaclone-deploy.timer` and wait until
   `systemctl status milaclone-deploy.service` shows the service is inactive
   or failed and `systemctl list-jobs` shows no pending deploy. Do this before
   merging any revert or replacing the database. Stop Compose watch, close
   board clients, pause integrations that write to the board, and let in-flight
   edits finish. If `pipeline` is running (including with only the `alexa`
   profile), drain pending captures and stop it. Stop `ranker` if it is enabled.
   Do both before taking the final backup.
2. Use the [backup command](#run-it-with-docker) to save and verify the current
   board in a separate directory. Use your app's URL if running outside Docker.
   Keep both copies. If verification fails, stop here before replacing anything.
3. Stop `app` before replacing `/data/board.db` (or `board.db` in your
   local data directory) with the compatible snapshot. Remove any remaining
   `board.db-wal` and `board.db-shm` sidecars from the newer database while
   the app is stopped.

Each restore replaces the board with that snapshot's state. Keep automatic
deployment paused while running the older version.

Once the required snapshot is in place, rebuild from the previous commit in Docker:

```bash
git checkout <previous-sha>          # `git log --oneline` to find it
docker compose up -d --build
```

Worth knowing:

- **Rebuilds reuse the named volumes.** Boards and uploads carry across
  deploys. Follow [Roll back](#roll-back) when restoring board data. Never use
  `docker compose down -v` to deploy — that deletes them.
- **Most rebuilds are fast.** `npm ci` is a cached layer keyed on
  `package.json` / `package-lock.json`; only dependency changes trigger the slow
  path where `better-sqlite3` recompiles.
- **The base deployment builds `app`.** The `tailscale` service runs a published
  image, so `--build` leaves it alone unless its own config changed.
- **Rebuild after editing `public/`.** Docker copies these files into the image,
  so a browser refresh alone won't pick up edits in your checkout.
- **Live-editing on the server:** `docker compose watch` syncs `public/` into the
  running container and restarts the backend on `server.js` / `routes.js` /
  `db.js` edits. After changing an unwatched backend module such as
  `tasklist.js`, rebuild `app` with `docker compose up -d --build app` before
  resuming watch. After an edit to `public/js/editor.js`
  has synced, run `docker compose restart app` to regenerate the editor bundle.
  Changes live only in that container until you commit and rebuild.

## Deploy automatically on push

A systemd timer on the server checks GitHub once an hour and deploys `main`
whenever it has moved, so a merged PR is live within about an hour without you
logging in. It only ever pulls: nothing on the internet reaches the server,
and `main` only changes through PRs that passed the required checks.

The timer runs `scripts/autodeploy.sh`, which wraps `scripts/deploy.sh` (same
backup, rebuild and health check as a manual deploy) and adds:

- **No overlapping runs.** A run that finds the previous one still building
  skips itself.
- **A broken commit is tried once.** If a deploy fails, that commit is written
  to `.autodeploy-failed` and skipped until a newer commit lands on `main`, so
  a bad build isn't rebuilt (and backed up) every hour. The app keeps running
  the last version that started.
- **A cheap check when nothing changed.** Each run reads `main`'s commit with
  one `git ls-remote` and, if that commit is already deployed, probes
  `/api/health` once on localhost. A healthy app means it exits silently, with
  no fetch, backup or Docker command; an app that isn't answering is redeployed.
- **Optional phone notification** after each deploy or failure (below).

### One-time setup on the server

1. The user that owns the checkout must be able to run Docker without sudo:
   `sudo usermod -aG docker $USER`, then log out and back in.
2. The checkout must be on `main` with no edits to tracked files
   (`git status` clean), as for `scripts/deploy.sh`.
3. `git fetch` must work without a password. A public repo needs nothing; if
   the repo is private, add a read-only
   [deploy key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys)
   and use the SSH remote.
4. Install the units, replacing `YOUR_USERNAME` and the path with yours:

   ```bash
   sudo cp deploy/systemd/milaclone-deploy.service deploy/systemd/milaclone-deploy.timer /etc/systemd/system/
   sudo nano /etc/systemd/system/milaclone-deploy.service   # User=, WorkingDirectory=, ExecStart=, EnvironmentFile=
   sudo systemctl daemon-reload
   sudo systemctl enable --now milaclone-deploy.timer
   ```

5. Try it straight away instead of waiting for the hour:

   ```bash
   sudo systemctl start milaclone-deploy      # runs one check now
   journalctl -u milaclone-deploy -n 50       # what it did
   ```

### Day to day

```bash
systemctl list-timers milaclone-deploy.timer   # when the next check runs
journalctl -u milaclone-deploy -f              # follow deploy output
sudo systemctl start milaclone-deploy          # deploy now, don't wait for the hour
```

- **Something urgent:** `sudo systemctl start milaclone-deploy` (or
  `scripts/deploy.sh`) deploys right away.
- **A deploy failed:** `journalctl -u milaclone-deploy` shows why. Push a fix
  to `main` and the next check deploys it. To retry the same commit (say the
  failure was a full disk you've since cleared), run `scripts/deploy.sh` by
  hand; a successful deploy clears the skip.
- **Working on the server by hand** (editing files, deploying a branch, rolling
  back): pause the timer first. Otherwise the next check refuses to run off
  `main` or on a dirty tree, and marks the current `main` commit as failed
  until a newer one lands (run `scripts/deploy.sh` once you're back on a clean
  `main` to clear that).

  ```bash
  sudo systemctl stop milaclone-deploy.timer    # pause
  sudo systemctl start milaclone-deploy.timer   # resume
  ```

- **Move-history upgrade:** if the `voice` profile is enabled, pause the timer
  before merging the change and follow [Upgrade move history with voice enabled](#upgrade-move-history-with-voice-enabled).
- **Rollback:** follow [Roll back](#roll-back) before merging a revert that
  crosses a database format change.
- **Turn it off:** `sudo systemctl disable --now milaclone-deploy.timer`.

### Optional: a notification on your phone

Put a webhook URL in `.env.autodeploy` next to `docker-compose.yml` (it is
gitignored):

```bash
AUTODEPLOY_NOTIFY_URL=http://127.0.0.1:8123/api/webhook/milaclone-deploy
```

After each real deploy or failure the script POSTs
`{"status":"deployed"|"failed","commit":"<sha>","host":"<name>"}`. In Home
Assistant, make an automation with a **Webhook** trigger (ID
`milaclone-deploy`, local only) and a **Notify** action to your phone, for
example `milaclone {{ trigger.json.status }} ({{ trigger.json.commit[:7] }})`.
A check that finds nothing new sends nothing.

## The focus page on a second screen

`/focus` is a full-screen page with your top three tasks, made to sit on a
screen next to your laptop all day. Hover over the page or focus a control
with the keyboard to reveal **List** and **Refresh**. The page fetches tasks
when it becomes visible again or when you select **Refresh**. Focus keeps the
tasks already on screen if a refresh fails. **Refresh** stays visible while
the app is offline or a refresh needs retrying.

On a Mac:

1. **An app window with no browser chrome.** In Safari, open
   `https://mila.your-tailnet.ts.net/focus` and choose **File → Add to Dock**.
   With Chrome instead:
   `open -na "Google Chrome" --args --app=https://mila.your-tailnet.ts.net/focus`.
2. **Open at login.** System Settings → General → Login Items → **+**, and pick
   the web app (Safari puts it in `~/Applications`).
3. **Leave display sleep on.** The screen can sleep overnight as usual; when it
   wakes, the page is visible again and loads the current order.

## Run it as a service (auto-start on boot)

Create `/etc/systemd/system/milaclone.service` (adjust the paths and user):

```ini
[Unit]
Description=milaclone
After=network.target

[Service]
Type=simple
User=YOUR_USERNAME
WorkingDirectory=/home/YOUR_USERNAME/milaclone
ExecStart=/usr/bin/node server.js
Environment=PORT=4321
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now milaclone
sudo systemctl status milaclone
```
