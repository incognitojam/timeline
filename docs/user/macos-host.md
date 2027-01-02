# Running Timeline on macOS (launchd)

Run the Timeline service as a background process on your Mac, managed by the
Timeline menu bar app through a per-user launchd **LaunchAgent**. It runs
the service packaged inside `Timeline.app` (API + scheduler + inbox watcher),
supervised by the OS so it starts at login and restarts on crash.

## Prerequisites

- The repository's pinned Bun on your `PATH` to build the app; see
  [Toolchain](../operations/development.md#toolchain). The installed service
  carries its own copy of that runtime.
- The pinned Go compiler (`mise install go`) to build the bundled Google Messages sidecar. Build with `mise exec -- tools/timeline-app/build.sh` from the repository root if mise is not activated. Go is not needed to run an installed app.
- Xcode 26 or later to build the app and its icon. The command-line tools alone
  are not enough.
- A checkout to build from. It does not need to remain after installation.

## Install

```bash
bun install
(cd web && bun install)
cd tools/timeline-app
./build.sh --install
```

This:

1. Builds and installs `~/Applications/Timeline.app`, embedding a LaunchAgent
   plist that points at the service inside the installed bundle.
   Source builds install in `~/Applications/Timeline.app`; signed DMGs also
   support `/Applications/Timeline.app`. Keep only one installed copy; the menu
   warns when both exist.
2. On first launch from `~/Applications`, Timeline registers and starts the
   bundled `dev.incognitojam.timeline-service` agent. If an older plist exists
   at `~/Library/LaunchAgents/dev.incognitojam.timeline-service.plist`, the app
   boots it out if loaded, renames it to
   `dev.incognitojam.timeline-service.plist.migrated`, then registers the
   bundled agent. The `.migrated` file is kept as the rollback safety net.

The API listens per your `config.toml` `[server]` block, defaulting to
`127.0.0.1` (local-only); set `0.0.0.0` or a LAN IP to expose it on your network. The
service runs with `NODE_ENV=production`, so set `AUTH_PASSWORD` in
`~/.config/timeline/env` before relying on it; without that password the API
refuses to start. Check it: `curl -s http://127.0.0.1:3001/api/health`.
For detailed service status, sign in to the web app and open `/status`, or use
`curl -u ':password' http://127.0.0.1:3001/status.md` for authenticated Markdown.
The packaged launcher also adds the standard Apple Silicon and Intel Homebrew
locations to `PATH`, allowing scheduled sources to find tools such as `rclone`
under launchd's minimal environment.

The packaged service requires absolute paths (or `~/...`, which it expands)
for its env file and configured file/database locations.
`build.sh --install` validates these before stopping the installed service, so
an older checkout-relative path cannot silently select a different database or
retarget a sync source. This includes persisted settings such as backup
destinations; the preflight error names the setting that needs an absolute path.

If macOS reports that the service agent requires approval, use the Timeline menu
item that opens System Settings -> General -> Login Items.

If the menu shows `Service agent: session-only registration`, launchd has the
bundled service agent loaded but macOS did not persist the SMAppService
background-item record. This can happen with a self-signed app; the app leaves
the already-loaded bundled job running and will try to reconcile again later.

If you need a starter config, copy
[`deploy/macos/config.toml.example`](../../deploy/macos/config.toml.example) to
`~/.config/timeline/config.toml` before enabling syncs.

## Enable syncing

The macOS template ships with the scheduler and inbox watcher off. To start
pulling data, keep any bootstrap `[sync.*]` examples you want for the one-time
import, keep any bootstrap `[inbox.sources.*]` examples you want, put credentials in
`~/.config/timeline/env` (see [Secrets](#secrets)), set `scheduler.enabled =
true` (and `inbox.watch_enabled = true` if using inboxes), then restart:
`launchctl kickstart -k gui/$(id -u)/dev.incognitojam.timeline-service`.

After first startup, sync-source settings live in `app-state.db` and are edited
from the web UI's Sync page. Sources with no saved settings, such as ones added
by an update, are listed under **Add source → Not set up** there. Turning one on from its
page saves its settings and moves it to the main list. `config.toml` `[sync.*]`
sections left behind are ignored and logged as a warning until removed.
Inbox sources move the same way and are edited on the same page; see
[Inbox sources](source-setup.md#inbox-sources).

## Secrets

API tokens and any env overrides go in `~/.config/timeline/env`. Timeline entry
points load this file before service modules open configuration or databases:

```sh
# ~/.config/timeline/env
AUTH_PASSWORD=choose-a-password
# Optional, the older way to allow MCP clients; see mcp.md for managed tokens.
MCP_TOKENS=token-1,token-2
DISCORD_TOKEN=...
# API key for an [llm.providers.*] OpenRouter provider (config.toml). AI features
# also need at least one [llm.providers.*] block — the key alone does nothing.
OPENROUTER_API_KEY=sk-or-...
# Overrides also work here, e.g. TIMELINE_PORT=3002
# Encrypted offsite media (see [media.r2] in config.toml). Generate the key with
# `openssl rand -base64 32` and BACK IT UP to a password manager — without it the
# offsite copy is unrecoverable.
MEDIA_ENCRYPTION_KEY=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
# Encrypted offsite database backups (see [backup.r2] in config.toml and
# Settings → Backups). Separate key from the media one for
# blast-radius isolation; same BACK IT UP caveat — without it the offsite
# backups are unrecoverable.
BACKUP_ENCRYPTION_KEY=...
```

Open **Settings → Backups** to check the database jobs. Each row links to its
Sync history or setup, and says why the latest run failed or was skipped. A
failure stays on the page until a backup succeeds, even if later runs are skipped.
A run interrupted by a restart isn’t a failure.
**Overdue** means more than two scheduled intervals have passed since the last
success, or since the first run if none has succeeded. A skipped run isn’t a
success. The last success follows the job even if you change its destination.
Retention is the configured target. The page doesn’t inspect backup files,
[test restores](#recover-database-copies) or count media in R2.

Credentials entered on a source's Sync page, such as Jellyfin's server token, are kept in `secrets.json` beside the env file, readable only by your user. Nothing reads them back: the page shows only whether one is set and when. They take effect on the next sync without a restart. They are not in either database, so the backup jobs don't copy them. A variable of the same name in the env file takes precedence, and the page shows it as read-only until you remove it there.

OAuth tokens (Monzo, Trakt, Swarm, Spotify, Google Health, Thriva) are in `app-state.db`, but the `backup-app-state` and `backup-offsite` copies leave them out. After restoring one of those copies, the sources need re-authorising: a sync attempt names the command for each. Thriva signs in again from `thriva.json` by itself. If a current token is also found somewhere else in the database, such as quoted in an error message, the backup fails rather than send it, and usually names the table and column to clear. Copies made by earlier versions still hold them.

For rclone-backed inbox sources, leave `RCLONE_CONFIG` unset to use rclone's
standard `~/.config/rclone/rclone.conf`, or set it here to another Mac-local
path.

The env file is sourced as a shell file by the packaged launcher, preserving
expansions such as `TIMELINE_DB_PATH="$HOME/.local/share/timeline/timeline.db"`.

`config.toml` is read once at service startup, so bootstrap changes — server
binding, database paths, media storage, scheduler globals, inbox settings, LLM
providers — and any edit to the env file need a restart:
`launchctl kickstart -k gui/$(id -u)/dev.incognitojam.timeline-service`.

Sync-source settings are the exception: they live in `app-state.db` (see
[Enable syncing](#enable-syncing)), and enable/disable changes made from the web
UI reach the scheduler worker over a lightweight `sync-config-changed` nudge with
no restart or file reload involved.

### Sync alerts

To receive alerts, set `TIMELINE_SYNC_ALERT_WEBHOOK` in the [env file](#secrets)
to a private HTTPS webhook URL. Keep the URL secret. Leave it unset to disable alerts.
If the URL is invalid, Timeline logs a configuration error and keeps syncing
with alerts disabled.

At startup and every minute afterward, the scheduler checks enabled sources for
three consecutive failures. Both scheduled and manually triggered sync jobs
count. Timeline sends one alert per streak, including a streak already in
progress at startup, and one when that source succeeds again. A request that
finds nothing new counts as a success. Deferred and cancelled runs do not break
the streak. A source that stops running entirely needs a separate host check.

When [Google Messages](source-setup.md#google-messages-setup) is waiting for
the phone, Timeline sends one overdue alert 24 hours after the last successful
sync. If no sync has succeeded yet, the clock starts at the first phone
deferral. A successful full sync clears the alert. Refreshing one conversation
doesn’t count.

An enabled database backup also alerts once when it is [overdue](#secrets), even
if every run since the last success was skipped. The alert waits for at least two
finished or skipped runs since then, the latest started after the deadline and
your last settings change. A Mac that was asleep gets a chance to back up first.
The alert clears when the backup succeeds. An overdue backup can follow a failure
alert for the same source, but doesn't send one.

The endpoint receives a JSON POST with the source name, state and failure count.
Timeline leaves out error messages, skip reasons and account details.

```json
{"event":"timeline.sync_health","changes":[{"source":"spotify","state":"failing","failures":3}]}
```

For an overdue source, `state` is `overdue` and `failures` counts its failures
since the last success or alert, which can be zero. On recovery, `state` is `recovered` and
`failures` is zero.

### Contact photos

Contacts, conversations and day cards share a profile picture across a person's linked accounts. For example, linking a Discord account to a phone contact lets their picture appear on WhatsApp cards too.

When a picture is needed, the Mac fetches it from a supported image host for Discord, GitHub, Spotify or Steam. That host sees the Mac's connection and the requested image. Timeline saves the picture with your other media, including in encrypted R2 storage if enabled. Linked contacts without a supported or saved picture show initials.

Timeline shows saved pictures immediately. If the source URL has changed or a day has passed, it checks in the background so the new picture may appear on your next visit. It keeps the last saved picture if a check fails and waits at least an hour before retrying the same URL. An unchanged picture doesn't create another history entry.

Open **Photo history** on a contact to see the versions Timeline saved. Dates show when Timeline observed each picture. Changes between visits can be missed, and older imports can't reconstruct a complete history. Unlinking an account removes its pictures from the contact's history but keeps them with the account.

### Local media cache limit

Set `[media].cache_limit_gib` in `config.toml` and enable the `media-evict` sync source to bound local media storage; eviction requires R2 to be enabled. Leaving the limit unset keeps the cache unbounded.

Eviction starts only when the cache exceeds the limit, then removes the oldest locally cached media confirmed durable in R2 until usage reaches 90% of the limit. For example, a 25 GiB limit targets 22.5 GiB after crossing 25 GiB. Whole blobs are removed, so the cache may finish below that target. If there are not enough durable blobs, eviction keeps the remaining local copies and reports the shortfall.

This leaves headroom for new media instead of evicting a small batch on every sync. Compared with trimming only to the limit, this moves up to an additional 10% of the configured capacity's oldest media offsite (plus the final whole blob). This is extra offsite media, not a cap on the total stored in R2; opening evicted media restores it on demand. Under-limit scheduled runs use a quick size estimate between full inventories, with full reconciliation on the first run after six hours even if the estimate stays below the limit.

## Operate

```bash
# Normal service output
tail -f ~/Library/Logs/timeline/service.log

# Warnings and errors
tail -f ~/Library/Logs/timeline/service.error.log

# Status / whether it's running
launchctl print gui/$(id -u)/dev.incognitojam.timeline-service

# Restart the packaged service
launchctl kickstart -k gui/$(id -u)/dev.incognitojam.timeline-service

# Stop the currently loaded agent (config and data are left in place)
launchctl bootout gui/$(id -u)/dev.incognitojam.timeline-service
```

To remove the app-owned service agent, quit Timeline and disable or remove
Timeline in System Settings -> General -> Login Items. `launchctl bootout` stops
the currently loaded job but does not change the Login Items registration.

### Back up history to R2

**History Backup** protects the main database independently of **Offsite Backup**
(app state) and media uploads. Install restic 0.16.4 or later and the SQLite CLI
with FTS5 on the host. Enable `[backup.r2]` and save the backup key separately
from the computer. Use the database path in the host's standard `config.toml`
and a dedicated prefix with one writer and no bucket expiry rules. Keep the
scheduler off on recovery machines until you intend to switch writers. Deleting
even old restic objects can break recent snapshots that reuse them.

In a private shell with the [host secrets](#secrets) loaded, set `ACCOUNT_ID`
and `BUCKET` to the account and bucket in `[backup.r2]`. Check that the base64
backup key has no surrounding whitespace. Use these exports for
setup and recovery. Only run the last command once, for a new repository.

```bash
export AWS_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID:?}" AWS_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY:?}"
export AWS_DEFAULT_REGION=auto RESTIC_PASSWORD="${BACKUP_ENCRYPTION_KEY:?}"
export RESTIC_REPOSITORY="s3:https://${ACCOUNT_ID:?}.r2.cloudflarestorage.com/${BUCKET:?}/timeline-restic"
restic init --repository-version 2
```

In **Settings → Backups → Timeline history · R2**, enable the job. It defaults
to daily. On a laptop, require an unmetered network and skip unknown connections.
Manual runs bypass those checks.

> **Warning:** macOS can hide the Wi-Fi name from Timeline. If it does, **Skip on
> blocked Wi-Fi networks** with **When network status is unknown** set to `skip`
> skips every scheduled run on Wi-Fi once any network is blocked in Settings. For
> this job, turn off **Skip on blocked Wi-Fi networks**, keep **Require unmetered
> network** on, and turn on Low Data Mode for each hotspot in the Mac's Wi-Fi
> settings.

Leave the size of the database and its SQLite
write-ahead log plus 8 GiB free on its volume. If the database or its snapshot
contains no events, the job fails before upload and leaves existing backups
in place. Each run builds a private SQLite snapshot beside the original,
runs SQLite's full integrity check and streams it to restic.
Scheduled runs recheck the network before uploading and before
downloading a restore. A transfer already in progress can continue on a new
network. The copy
preserves page positions so restic can reuse unchanged chunks. Unused space
can contain remnants of deleted rows. Treat restored files as sensitive.
Restic compresses and encrypts before upload. The size shown is the full
snapshot size. R2 charges for the amount stored.

On the first run and whenever the last check was at least seven days ago,
the job streams the new snapshot back and checks its SHA-256 before expiring older
copies. Allow for a full download on those runs. The job keeps the most recent
snapshot for each of seven days, four weeks and three months with backups.
Periods can overlap. Check Sync history for failures. After an abrupt shutdown,
check for an abandoned `.history-backup-*` directory beside the database and
check for stale restic locks before retrying. Interrupted or failed checks can
leave snapshots tagged `timeline-history-pending`. These still cost storage and
are excluded from automatic retention and the recovery list below. Once a
newer backup has passed verification, inspect `restic snapshots --tag
timeline-history-pending`. To discard a failed attempt, check its full ID
with `restic forget --dry-run ID` first, then run `restic forget ID --prune`.

To recover, use the same exports and original key. Run
`restic snapshots --tag timeline-history`, choose a snapshot ID and run
`restic restore ID --target NEW_PRIVATE_DIRECTORY` in a private directory.
Use the resulting `timeline.db` as the history snapshot below. Keep the live
database untouched.

### Recover database copies

Use a trusted Timeline checkout and the [pinned Bun](../operations/development.md#toolchain)
with dependencies installed. Choose completed snapshots from the backup folders,
leaving the originals in place. The command refuses links and WAL-mode files.
For a pair, choose copies taken close together.
To use the encrypted offsite copy of app state, download the object under
`app-state/` from the backup bucket, keep its original filename and supply
the original `BACKUP_ENCRYPTION_KEY` through the environment. You can omit
either input to check just one database.

Run from the checkout with a **new directory** on private local storage
that supports Unix permissions and hard links, such as APFS or ext4.
Allow space for the full plaintext copies. This example reads the snapshot
paths from `TIMELINE_SNAPSHOT` and `APP_STATE_SNAPSHOT`.

```bash
bun --no-env-file src/backup/recover.ts \
  --timeline "${TIMELINE_SNAPSHOT:?}" --app-state "${APP_STATE_SNAPSHOT:?}" \
  --out "$HOME/timeline-recovery"
```

The command works offline and opens only the copies. It checks the expected
tables and runs SQLite’s full integrity check, which can take a while. Use the
resulting `timeline.db` or `app-state.db` only if the command exits successfully.
An interrupted or failed attempt may leave private files in the output directory.
If the directory still exists, use a fresh one to retry.

This leaves the running service alone. It doesn’t check that the two snapshots
agree, recover media or restore [host credentials](#secrets). Keep the copies
isolated from live data and sync jobs.

### Find slow pages

From a checkout on the host, run `python3 scripts/slow-pages.py ~/Library/Logs/timeline/service.log`.
The report groups the last 24 hours by route template, omitting request paths
and query values. It flags server errors, timeouts, repeated waits of a second
or more, and increases in the 95th percentile compared with the preceding week.
Only entries with route templates count, so older logs won't populate the baseline.

Page timings estimate when the browser can paint after the initial active
queries settle. Cached data can display during a refresh. Background tabs,
abandoned navigations and requests outside the query cache can leave gaps.
API timings measure GET requests separately, including background requests.

## Remote access (tailnet only)

Timeline can serve the local service to your own tailnet at a stable
`https://<node>.ts.net` URL via [Tailscale Serve](https://tailscale.com/kb/1312/serve).
Only devices on your tailnet can reach it, unless you turn on
[public access](#public-access) for a limited time.
The menu bar app owns a second LaunchAgent
(`dev.incognitojam.timeline-tailscale`) that runs a **userspace** `tailscaled`
just for this — no root, no TUN device, no system extension, separate from any
GUI Tailscale.app you may run.

**Prerequisite:** `brew install tailscale` (provides `/opt/homebrew/bin/tailscaled`
and `/opt/homebrew/bin/tailscale`). Until it's installed the menu shows
"Remote Access: Tailscale not installed".

**Opt in:** Remote Access is off until you choose **Set Up Remote Access…** in
the menu. That creates the state directory and registers the agent, then the
menu offers **Log In to Tailscale…** — click it, authorize the node in the
browser that opens, and the menu shows an unticked **Public Access** switch with
"Tailnet only" under it, a **Copy URL** button and a **Remote Access** submenu
that shows the node's DNS name. The app never re-runs
login on its own (that would regenerate the node key and orphan a pending
authorization); login is always a button click.

On Android, connect to your tailnet and open the copied HTTPS URL in Chrome.
Choose **⋮ → Add to Home screen → Install**. Timeline still needs a connection
to your Mac. After a service update, swipe Timeline away in Recents and reopen
it from its icon to load the new version.
Use Chrome 156 or later for sharing. Chrome usually checks for new share targets daily. To get them sooner, uninstall Timeline and install it again.

- **State directory:** `~/.local/share/timeline/tailscale/` — daemon state,
  socket (`tailscaled.sock`). **Login and serve config persist here**, so a
  daemon restart needs no re-login; the agent just keeps `tailscaled` alive
  (`KeepAlive`).
- **Socket:** every `tailscale` CLI call for this node must pass
  `--socket=~/.local/share/timeline/tailscale/tailscaled.sock`, or the CLI talks
  to the GUI Tailscale.app instead.
- **Serve config:** while the node is running, the app checks its serve config
  regularly and on wake. It serves HTTPS on port 443 as a reverse proxy to
  the service port from your `config.toml` `[server]` block (default `3001`),
  which is the form that adds Tailscale's identity headers, such as
  `Tailscale-User-Login`. If it finds Funnel on for any port, including a config
  left by an older version of the app, it runs `tailscale serve reset` and serves
  to the tailnet again, unless public access is on. Serve config you add to
  this node by hand is removed whenever Funnel is found on or `tailscaled`
  starts. If the app can't confirm the node is tailnet only, the
  menu says so instead of showing the address; turn Remote Access off if that
  persists.
- **Logs:** `~/Library/Logs/timeline/tailscale.log` (and `.error.log`).

**Firewall prompt:** with the macOS firewall on, the first connection from
another device can make macOS ask whether `tailscaled` may accept incoming
network connections. Choose **Allow**: it lets tailnet devices connect directly
to this node instead of through Tailscale's relays, which are
[slower](https://tailscale.com/kb/1257/connection-types). Homebrew's
`tailscaled` is ad-hoc signed, which identifies only that exact build, so the
prompt may appear again after `brew upgrade tailscale`.

**Turn off:** choose **Turn Off Remote Access** in the menu (in the
**Remote Access** submenu once the node is running). This unregisters
the agent (stopping `tailscaled`) but keeps the state directory, so re-enabling
via **Set Up Remote Access…** needs no re-login. The off state is
recorded in `~/.local/share/timeline/tailscale.disabled`.

**Manual takeover:** if you set `tailscaled` up by hand and it's still running
from a shell session, quit that process before the agent can bind the socket —
two daemons can't share it.

### Public access

To let a client outside your tailnet, such as a Claude.ai custom connector,
reach the service's [MCP endpoint](mcp.md#remote-http), tick **Public Access**
in the menu. Public requests reach only MCP, with the limits described
there. The app turns on [Tailscale Funnel](https://tailscale.com/kb/1223/funnel)
at the same address, the menu shows "Public until" the time it ends under the switch,
and the menu bar icon becomes a globe. It stays public for 30 minutes, and
while it is in use the end moves out to 20 minutes after the latest MCP request
that arrived over Funnel with a valid token, but never past a day from when it
was turned on. Requests without a valid token, and requests from the
tailnet, never move it. The app learns of that use from the service's
`/api/health` (`mcp.lastPublicCallAt`, Unix seconds) each time it checks the
node, and the menu shows the new end. It goes back to tailnet only when
that time comes, when you untick **Public Access**, when you turn Remote
Access off, when you quit Timeline, and whenever `tailscaled` starts, such as
after the Mac restarts. An update that relaunches Timeline pauses it instead:
Funnel goes off while the update installs, and the reopened Timeline shows
**Public Access** ticked with "Resumes after the update" under it, then
"Making public…", and resumes with the same end time. It resumes only within
5 minutes of the quit, before the end time, and if neither the Mac nor
`tailscaled` restarted in between. Quitting Timeline yourself, even while an
update waits, ends it for good. Each `tailscaled` start resets the node's serve config,
so after a restart the service is not reachable even from the tailnet until
Timeline is running again; enable **Launch at Login** (under **Settings**) to
keep Remote Access available.

The end time is kept in `~/.local/share/timeline/tailscale-public-access`.
Each time the app checks the node, including at launch and on wake, it turns
Funnel off unless that file allows public access at that moment: missing,
unreadable, ended, longer than a day, or starting later than the clock now
reads (the clock moved back) all mean tailnet only. While the app turns Funnel
on, the menu shows "Making public…". If Funnel can't be turned
on, the node stays tailnet only, an alert says why, and until you try again or
turn Remote Access off the menu shows **Could not make public…**, which shows
the reason again; when Funnel is not allowed, it shows the guidance below
instead. The app gives
`tailscale funnel` 10 seconds, so it stops waiting for you to allow Funnel after
that.

Funnel being on does not make the address answer from the internet straight
away: Tailscale's public DNS record for the node can take up to 10 minutes to
appear, and a client that looked the name up before then may keep the "no such
name" answer for up to 5 more minutes. So after Funnel comes on, including after
an update resumes it, the menu shows "Public until …, checking reachability…" while the app
checks from its own end, a few times over 15 minutes and then not again. It asks
the `ts.net` name servers (Tailscale's DNS provider) for the node's public
address directly, so the node's name never goes to a shared resolver, then
requests `/mcp` with no credentials from that address. Only a Funnel relay
answers there for the node's name, so an answer proves the path a hosted client
takes; the answering check adds one `mcp.refused` line (401, over Funnel,
User-Agent `curl/…`) to `service.log`. The menu then shows "Public until …, extends while in use" (just
"Public until …" once it has reached a day) and **Copy URL**. If no check gets an answer, it shows "not confirmed reachable",
**Last check failed…**, which shows the reason, and **Check Again**, and the node stays public until it ends as
usual. "answered HTTP 503" means no MCP token exists yet. A network that
answers DNS queries itself instead of passing them on can make every check
report that the record is not there. Add a connector once the menu says
"Public until …" without "checking" or "not confirmed". If the share ends
before the connector first connects, tick **Public Access** again.

If the alert and the menu say Funnel is not allowed for this device, the
tailnet policy file doesn't give it the `funnel` node attribute (or HTTPS
certificates are off for the tailnet). There is no Funnel switch on the
device's Machines page. When Tailscale printed a link for allowing it, the
alert and the menu offer **Enable Funnel in Tailscale…**. To do it yourself, an Owner,
Admin or Network admin opens **Access controls** in the
[admin console](https://console.tailscale.com/admin/acls) and adds a `nodeAttrs`
entry, either with **Add Funnel to policy** in its Funnel section or by hand:

```jsonc
"nodeAttrs": [
  {
    "target": ["autogroup:member"],
    "attr": ["funnel"],
  },
],
```

`autogroup:member` lets every member's devices use Funnel; narrow `target` to a
user such as `alice@example.com` or a tag to limit it. Then tick **Public Access**
again. See [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) for the
other requirements.

If Timeline is force-quit or crashes while the service is public and
`tailscaled` keeps running, or is quit within a second or two of ticking
**Public Access**, Funnel can stay on until Timeline next runs,
which starts tailnet only, or `tailscaled` restarts, or until you turn it off with
`tailscale --socket=~/.local/share/timeline/tailscale/tailscaled.sock serve reset`.

## Stopping the service for maintenance

Create the maintenance hold before booting out the app-managed agent:

```bash
touch ~/.local/share/timeline/service.hold
launchctl bootout gui/$(id -u)/dev.incognitojam.timeline-service
```

While `service.hold` exists, the menu bar app does not migrate, register,
self-heal, or kickstart the service agent. The health line may still show
`Service: not responding`, which is expected while the service is stopped. When
maintenance is done, remove the hold:

```bash
rm ~/.local/share/timeline/service.hold
```

Timeline restores the service within the next 30s poll, or immediately if you
choose **Restart Service** (in the menu while the service is down, otherwise
under **Settings**) or relaunch the app after removing the hold. A bare
`launchctl bootout` without the hold self-heals within about 30s by design.
Do not manually `launchctl bootstrap` the bundled plist from the app bundle:
SMAppService-managed plists with `AssociatedBundleIdentifiers` must be submitted
through SMAppService, and manual bootstrap fails with EIO.

## Rebuilding the people index

`event_people` lists, for each event, the people it is filed under. A build
that changes which people that is, such as the one that files a group message
under its sender only, applies the change to new events at once and leaves
rows written under the old rule in place until the table is rebuilt.
`verify-event-people` reports those rows as `REBUILD NEEDED`. The rebuild
derives the table again from `events.people`; it changes no event.

The command blocks below are meant to be pasted whole into a terminal. They
contain no comments, because interactive zsh does not treat `#` as one.

### Before you start

The scripts run from a checkout at the commit of the installed build, shown in
the web app's **Settings → Version & build**. The packaged service does not
carry them, and they write the same trigger definitions as the service: a
checkout at an older commit would put the old triggers back. After installing
a build, never point an older build or checkout at the database.

First set two variables by hand: `DB` to the database's path (`[database].path`
in `~/.config/timeline/config.toml`, by default the path below) and `COMMIT`
to the commit Settings shows, for example `COMMIT=abc1234`. Then, in any
checkout:

```bash
DB="$HOME/.local/share/timeline/timeline.db"
cd ~/src/timeline
git fetch origin
git checkout --detach "${COMMIT:?}"
bun install --frozen-lockfile
```

Every command below uses `"${DB:?}"`, so it stops if `DB` is unset instead of
falling back to a `timeline.db` in the checkout. The scripts load the SQLite
library named by `TIMELINE_SQLITE_LIBRARY_PATH` in `~/.config/timeline/env`,
as the service does, and refuse a SQLite older than they need. They print the
database path, its event count, and the SQLite version with the library it
came from. Check those lines before going further: the `SQLite:` line names
the library `grep TIMELINE_SQLITE_LIBRARY_PATH ~/.config/timeline/env` shows,
or Bun's default library if the env file sets none. Compare the `Events:` line
with the event count on the status page.

**Measured.** A rehearsal on a copy of a database with 3,433,720 events, whose
table went from 45,909,346 rows to 3,397,044, gave the figures the steps below
refer to:

- the check before the rebuild took 888 seconds (about 15 minutes);
- the rebuild and the check after it took 867 seconds (about 14.5 minutes);
- the WAL peaked at 1.07 GB, 316 bytes per new row;
- free space dipped by about 4 GB;
- the database file stayed the same size.

**Space.** The WAL holds every page the rebuild writes, and the index sorts
write temporary files in `TMPDIR` on the same volume; together they made the
measured dip. The file does not grow, because the rebuild reuses the old
table's space inside it. APFS local snapshots can pin overwritten blocks and
take more; list them with `tmutil listlocalsnapshots /`. The scripts report
the WAL's peak but not the temporary files, so to see the true lowest free
space, watch it from a second terminal while a step runs:

```bash
while sleep 5; do df -k "${DB:?}" | tail -n 1; done
```

`timeline.db` stays the same size on disk. The space the old rows used is free
inside the file and reused by later writes; it is not returned to the volume.

### Rehearse on a copy

Rehearse on a copy-on-write clone in the same volume, with the service still
running. The clone shares blocks with the database until it is written, and
the rehearsal writes 2–3 GB into it. The script is run with `TIMELINE_DB_PATH`
set to the copy: that only keeps a checkout's `.no-local-db` marker (left by
`bun run setup` when no local database was prepared) from stopping it with an
unrelated error, since the script opens nothing but the copy.

```bash
df -h "${DB:?}"
mkdir ~/timeline-rehearsal
cp -c "${DB:?}" ~/timeline-rehearsal/timeline.db
TIMELINE_DB_PATH="$HOME/timeline-rehearsal/timeline.db" bun run src/scripts/rehearse-event-people-rebuild.ts "$HOME/timeline-rehearsal/timeline.db" | tee ~/rehearsal-report.txt
rm -r ~/timeline-rehearsal
```

The clone omits the live WAL, so it can lack the last few MB of writes, and a
clone taken while the service checkpoints can be torn. If the rehearsal stops
on drift, make a fresh copy and rehearse once more before investigating.

The script finds the live database the way the service does, from the env
file and the config it names. It refuses a copy in that database's directory,
a copy whose database, `-wal` or `-shm` is the same file as one of the live
database's (by device and inode, through symlinks), and a copy with a
symlinked `-wal` or `-shm`. It cannot recognise the same file reached through
another mount, such as a network share of the data volume, so make the copy
with `cp -c` as shown.

It stops without changing the copy if the copy has no events or has drift.
Otherwise it installs this build's triggers, rebuilds, verifies and truncates
the WAL, printing one JSON line per step with counts, sizes and timings only,
never names or content. It ends with a summary and exits non-zero if anything
fails. The rehearsal passes when every line of the summary says `PASS`:

- the copy has events, and member rows from before the rule for the rebuild to
  drop;
- no drift before the rebuild, and every check clean after it, with no member
  rows from before the rule left;
- the WAL's peak within 400 bytes per new row;
- the WAL's peak plus 900 bytes per new row for writes outside the WAL (the
  index sorts' temporary files and the copy's copy-on-write) within the 10 GB
  free-space floor below.

Both per-row figures sit a little above the measured ones.

The `DECIDE` line points at the figures the decision rests on, in the `after`
step: `eventsNoLongerHiddenBySource`, the events per source that hiding a
contact will no longer hide, and `identitiesNowWithoutEvents`.

### Rebuild

The first two steps run with the service up; if either stops you, nothing has
changed and nothing is held.

1. **Free space.** `df -h "${DB:?}"` must show at least 10 GB available. Stop
   if less is free.

2. **Backup.** On the web app's Sync page, open the `backup` source and run it
   with **Sync Now**. Sync Now stays disabled until the source is on: if its
   row shows Disabled, or it is listed under **Add source → Not set up** (see
   [Enable syncing](#enable-syncing)), first set its **Backup directory**, turn
   on **Automatic sync** and save. It writes `timeline-<date>T<time>.db` to
   that directory, normally on the NAS, and keeps only the most recent copies,
   so this one will be pruned by later runs. Set `BACKUP_DIR` to that directory and `KEEP_DIR` to a directory
   outside it with room for a copy as large as `timeline.db`, for example a
   folder beside it on the NAS. When the run has succeeded, keep the newest
   copy and check it opens and counts the events the status page shows (this
   reads the whole file, so it takes a while on a NAS):

   ```bash
   BACKUP="${BACKUP_DIR:?}/$(ls -t "${BACKUP_DIR:?}" | grep -E '^timeline-.+[.]db$' | head -n 1)"
   cp "${BACKUP:?}" "${KEEP_DIR:?}/"
   BACKUP="${KEEP_DIR:?}/$(basename "${BACKUP:?}")"
   BACKUP="${BACKUP:?}" bun -e 'import { Database } from "bun:sqlite"; const db = new Database(process.env.BACKUP, { readonly: true }); console.log(db.query("PRAGMA quick_check").get(), db.query("SELECT COUNT(*) AS events FROM events").get())'
   ```

   Stop unless it prints `quick_check: "ok"` and the expected event count.
   Keep `BACKUP` set for the restore below.

3. **Hold the service** as in [Stopping the service for
   maintenance](#stopping-the-service-for-maintenance), and confirm it is down:

   ```bash
   touch ~/.local/share/timeline/service.hold
   launchctl bootout gui/$(id -u)/dev.incognitojam.timeline-service
   curl -s http://127.0.0.1:3001/api/health || echo "stopped"
   ```

   From here, releasing the hold means `rm ~/.local/share/timeline/service.hold`;
   the service answers again within about 30 seconds.

4. **Verify and rebuild.** One command checks the table, stops if it finds
   drift, and otherwise rebuilds it and checks the result:

   ```bash
   TIMELINE_DB_PATH="${DB:?}" bun run src/scripts/verify-event-people.ts --force-rebuild --verbose
   echo "exit $?"
   ```

   It prints the `Database:`, `Events:` and `SQLite:` lines first; check them,
   and stop it with Ctrl-C if one is wrong. Then it checks the table inside one
   read transaction, which is why the service is held, and shows four `PASS`
   lines and a `REBUILD NEEDED` line counting the old rows. If the check finds
   drift, it prints samples of it (`--verbose` costs nothing otherwise) and
   `NOT REBUILDING`, and exits 1 before changing the table. Otherwise it prints
   `Rebuilding in one transaction...` and rebuilds, printing nothing more until
   `Rebuild committed: … Verifying...`: most of that stretch is SQLite reading
   every page of the old table to free it, so a long silence is expected. Then
   it checks the new, much smaller table.

   The check and the rebuild take the measured times above, so the service is
   held for about 30 minutes in all.

   - **Exit 0, `REBUILD COMMITTED AND VERIFIED`:** continue.
   - **Exit 1, `NOT REBUILDING`:** the check found drift the rule change does
     not explain, and the table has not changed. Release the hold, read the
     samples printed above it (which check failed, and for which events), and
     find the cause before anything else. Repairing real drift is
     `--rebuild`'s job once it is understood: it checks again and rebuilds the
     whole table, under the hold, as in this step.
   - **Exit 1 otherwise:** it stopped before the rebuild began, so the table
     has not changed: the database is missing or has no events, its SQLite is
     too old, or an error came first. Release the hold, check `DB`, and report
     any error. This build's schema may already be installed, which the
     service does at start anyway.
   - **Exit 2, `REBUILD FAILED AND ROLLED BACK`:** the old table is intact; a
     full disk ends here too. Truncate the WAL (step 5), release the hold
     (step 6), and report the error.
   - **Exit 3, `REBUILD COMMITTED, BUT VERIFYING IT …`:** the new table is in
     place but not shown clean. Keep the hold, so nothing writes to it, and
     check it again:

     ```bash
     TIMELINE_DB_PATH="${DB:?}" bun run src/scripts/verify-event-people.ts
     ```

     If it passes with no `REBUILD NEEDED` line, continue. If not, either
     rebuild again (`--rebuild` rather than `--force-rebuild` if it reports
     drift) or restore the backup (below), then release the hold.
   - **Stopped (Ctrl-C, a power loss, exit 130, or no exit line):** go by the
     last line it printed. Before `Rebuilding in one transaction...`, nothing
     has changed: release the hold. After it but before `Rebuild committed`,
     the rebuild never committed and the old table is intact: as exit 2. After
     `Rebuild committed`, the new table is in place, unverified: as exit 3. If
     you can't tell, keep the hold and run the check above without flags: a
     `REBUILD NEEDED` line means the old table is intact (as exit 2), and none
     means the new table is in place (as exit 3).

5. **Truncate the WAL**, after any rebuild that started, whether it committed
   or rolled back; otherwise the WAL keeps its peak size:

   ```bash
   DB="${DB:?}" bun -e 'import { Database } from "bun:sqlite"; const db = new Database(process.env.DB); console.log(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get())'
   ls -l "${DB:?}-wal"
   ```

   Expect `busy: 0`, and a WAL of 0 bytes or no such file: SQLite removes it
   when the last connection closes.

6. **Release the hold.** The service takes up to about 30 seconds to answer:

   ```bash
   rm ~/.local/share/timeline/service.hold
   sleep 30
   curl -s http://127.0.0.1:3001/api/health
   ```

Afterwards, check `/status` is healthy and `service.error.log` is quiet, and
open a contact who belongs to large group chats: their counts drop to the
messages they sent, their Conversations list shows the groups they wrote in,
and the unlinked-people list loses group members who never wrote.

### The way back

The rebuild changes only derived rows. A failed rebuild has already rolled
back, and a committed one that looks wrong can be derived again by a corrected
build's `--force-rebuild`, or `--rebuild` if its check finds drift. Rebuilding
under the old rule in place needs WAL space as large as the old table, so it
may not fit. To return to the state
before the rebuild, or if `PRAGMA quick_check` ever fails, restore the copy
kept in step 2. Events synced after the backup was taken and before the hold
are lost, and later syncs may not fetch them again, because the sync state in
`app-state.db` has already moved past them.

First confirm the kept copy is there, with `BACKUP` set as in step 2:

```bash
ls -l "${BACKUP:?}"
```

Go on only if it lists the file. Then hold the service:

```bash
touch ~/.local/share/timeline/service.hold
launchctl bootout gui/$(id -u)/dev.incognitojam.timeline-service
```

Move the current database aside (to `~/timeline-before-restore`, or to the
NAS if the volume lacks room for both), copy the backup in and release the
hold. Each command runs only if the one before it succeeded, so a failure
leaves the service held and the moved files where they are; `mkdir` fails if
`~/timeline-before-restore` is left over from an earlier restore.

```bash
mkdir ~/timeline-before-restore &&
  mv "${DB:?}" ~/timeline-before-restore/ &&
  { if test -e "${DB:?}-wal"; then mv "${DB:?}-wal" ~/timeline-before-restore/; fi; } &&
  { if test -e "${DB:?}-shm"; then mv "${DB:?}-shm" ~/timeline-before-restore/; fi; } &&
  cp "${BACKUP:?}" "${DB:?}" &&
  rm ~/.local/share/timeline/service.hold &&
  echo "restored and released"
```

If it printed `restored and released`, the service answers within about 30
seconds:

```bash
curl -s http://127.0.0.1:3001/api/health
```

Keep `~/timeline-before-restore` until the restored service checks out, then
remove it.

## Moving Amex to the bank import

Amex has an importer of its own from before Timeline could import any bank's
statements. `move-to-bank.ts` moves its events to the bank import in place, so
they keep their event IDs and later Amex files match them. It is a one-off, and
goes away with the old importer.

It reads every event again from its original row, and changes nothing unless
each one comes out the same. Without `--apply` it only checks. It prints counts
and event IDs, never what is in an event.

**Build it** into one file, in a checkout at the commit **Settings → Version &
build** shows, on any machine:

```bash
bun install --frozen-lockfile &&
  bun build src/platforms/amex/scripts/move-to-bank.ts --target=bun --outfile=move-to-bank.js
```

Copy the file to your home folder on the Mac, where the app's own Bun runs it.
It uses the same SQLite library as the service: if `~/.config/timeline/env`
names one, that must be a full path without variables.

Paste this into the terminal you will use, with `DATA` set to the folder of
`timeline.db`. `at_rest` checks that nothing is using the databases:

```bash
DATA="$HOME/.local/share/timeline"
HOLD="$HOME/.local/share/timeline/service.hold"
BUN="$HOME/Applications/Timeline.app/Contents/Resources/timeline-service/bin/bun"
amex() { "$BUN" --no-env-file --no-install ~/move-to-bank.js --data "$@"; }
at_rest() {
  test -e "$HOLD" || { echo "There is no hold."; return 1; }
  for file in "${DATA:?}"/{timeline,app-state,embeddings}.db; do
    test ! -e "$file" || test -z "$(lsof -t "$file")" || { echo "A program has ${file##*/} open."; return 1; }
    test ! -s "$file-wal" && test ! -s "$file-journal" || { echo "${file##*/} has changes waiting beside it."; return 1; }
  done
}
```

Each block below has worked only if it ends by saying so. If one stops, the
service stays stopped; `rm "$HOLD"` starts it again.

**Stop the service** and keep it stopped:

```bash
touch "$HOLD" &&
  launchctl bootout --wait gui/$(id -u)/dev.incognitojam.timeline-service &&
  echo "Stopped."
```

**Check, and copy the databases** to a private folder. If the check refuses,
nothing has changed: remove the hold, and Amex files import as before. If a copy
fails, remove `~/timeline-copying` and paste the block again:

```bash
amex "${DATA:?}" && at_rest &&
  test ! -e ~/timeline-before-amex &&
  mkdir -m 700 ~/timeline-copying &&
  cp -c "$DATA/timeline.db" "$DATA/app-state.db" ~/timeline-copying/ &&
  { test ! -e "$DATA/embeddings.db" || cp -c "$DATA/embeddings.db" ~/timeline-copying/; } &&
  mv ~/timeline-copying ~/timeline-before-amex &&
  echo "Copied."
```

**Move them.** Both databases change together or not at all. If this is
interrupted, paste it again:

```bash
test -d ~/timeline-before-amex &&
  amex "${DATA:?}" --apply &&
  rm "$HOLD" &&
  echo "Moved."
```

**Undo it** with the service stopped as above. This works until the next file
is imported or the account's settings are changed, other than its name, so look
through the events and Sync first. To move them again later, remove
`~/timeline-before-amex` and start from the copying:

```bash
amex "${DATA:?}" --undo &&
  rm "$HOLD" &&
  echo "Undone."
```

**Go back to the copies** only if the undo refuses, with the service stopped as
above. Anything imported or synced since is then only in
`~/timeline-amex-replaced`. The first line may refuse too, which is fine: it
lets SQLite finish anything that was interrupted, where it happened.

```bash
amex "${DATA:?}"
at_rest &&
  test -s ~/timeline-before-amex/timeline.db &&
  test -s ~/timeline-before-amex/app-state.db &&
  mkdir -m 700 ~/timeline-amex-replaced &&
  mv "$DATA/timeline.db" "$DATA/app-state.db" ~/timeline-amex-replaced/ &&
  { test ! -e "$DATA/embeddings.db" || mv "$DATA/embeddings.db" ~/timeline-amex-replaced/; } &&
  { test ! -e "$DATA/amex-before-bank.json" || mv "$DATA/amex-before-bank.json" ~/timeline-amex-replaced/; } &&
  cp -c ~/timeline-before-amex/*.db "$DATA/" &&
  amex "$DATA" && at_rest &&
  rm "$HOLD" &&
  echo "Gone back to the copies."
```

If it stops after making `~/timeline-amex-replaced`, the current databases are
in that folder, so keep the hold. Put them back, then paste the block above
again:

```bash
at_rest &&
  find ~/timeline-amex-replaced -type f -exec mv {} "$DATA/" \; &&
  rmdir ~/timeline-amex-replaced &&
  echo "Put back."
```

If that folder is from an earlier time you went back, move it elsewhere first.
Keep it until you have looked through Timeline and miss nothing from it.

**Clean up** once you are happy with the move, as you can't undo it or go back
afterwards. The copies hold everything in Timeline, and `amex-before-bank.json`
the original transactions. None of it is in a backup, and only you can read it:

```bash
rm -r ~/timeline-before-amex "${DATA:?}/amex-before-bank.json" ~/move-to-bank.js &&
  echo "Cleaned up."
```

The account is called "American Express" until you rename it in Sync. Backups
copy the whole database each time, so the next one includes the move.

## Updating

Every installed build checks for updates automatically and offers **Check for Updates…** in the menu's **Settings** submenu. Installation asks for confirmation unless you opt into automatic downloads. The same submenu shows and changes both choices at any time: **Check for Updates Automatically** and **Download and Install Updates Automatically**, which is greyed out while automatic checks are off. The second is the same setting as the checkbox in Sparkle's update window. **Install Update and Relaunch…** resumes a staged update. Any normal quit while an update is staged first holds and stops the service. Quitting from the menu while the ready-to-install window is open, or after choosing **Install on Quit** when offered, leaves the service stopped until Timeline is opened again; opening the app recovers its update hold. A manual maintenance hold refuses the update and stays in place. The menu says why. An update you asked to install also shows an alert. An automatic one shows none, so Timeline goes on managing the service and restores it once the hold is removed. The update then stays staged until you quit Timeline or choose **Install Update and Relaunch…**.

Updates replace `Timeline.app`; the running service never pulls or builds a git
checkout. For signed downloads, follow [macOS distribution](../operations/macos-distribution.md).
For a source installation, rebuild and install from an updated checkout:

```bash
git pull
bun install --frozen-lockfile
(cd web && bun install --frozen-lockfile)
(cd tools/timeline-app && ./build.sh --install)
```

Google Messages updates with the app. Its pairing state stays in `~/.local/share/timeline-gmessages`; an old standalone executable there is left untouched. With no binary override, sync automatically uses the bundled copy. If **Sidecar binary** has an explicit old path, choose **Use default** and save in the sync dashboard. No re-pair is needed; see [Google Messages setup](source-setup.md#google-messages-setup).

The product version comes from the root `package.json` and is advanced through
the release process documented in [releases.md](../operations/releases.md). Local app and
service builds use the same build-number script as packaging CI; use a full-history
checkout and see [build numbering](../operations/releases.md) for the override.
A branch ahead of `main` can out-number the next
release, delaying update offers until a release has a higher build number.
Development rebuilds remain distinguishable by the source commit shown in the web
app's **Settings → Version & build**.

The installer creates the maintenance hold, stops the service before replacing
the bundle, retains `~/Applications/Timeline.app.previous`, clears the hold,
and launches the new app. The web app's **Settings** page reports the running
release, build, and source commit without contacting a git remote.

Sparkle replaces the whole app while preserving configuration, databases, media, and capture preferences. If automatic downloads are opted in, Timeline installs and relaunches as soon as the update is ready. If relaunch fails, the service remains held until Timeline is opened again. Sparkle does not retain `Timeline.app.previous` and does not offer downgrades: rollback requires manually installing an older DMG under the maintenance-hold procedure, then reopening Timeline to recover its update hold. Moving from a self-signed source build to Developer ID may require approving Screen Recording and Login Items again.

### Updating only the service

A service payload is the service's JavaScript and web app without its native parts, which keep running from the installed app. Use one only when nothing native changed since the installed app was built. `python3 scripts/ci/native_check.py app-commit <full commit SHA>` prints the last commit that needed a new app; published payloads record its build as the oldest app that may run them.

**Settings → Install Service Update…** installs the payload last published by the Service payload workflow ([releases.md](../operations/releases.md#service-payloads)). It checks the manifest's signature against the key in the app, then that it is a darwin-arm64 service payload newer than both the app and the installed payload and needing no newer app. It shows the build and asks before going on, or says there is nothing to install when the service is already up to date or the payload needs a newer app. It then downloads the archive into `service-payloads/.staging`, checks its size and SHA-256, and unpacks it. Every file must be a plain file listed in the manifest with a matching hash, and nothing may be missing or extra. The new service must then pass `--check-config`. Only after all of that does it switch `current` and restart the service, leaving the app and Remote Access running. The old `current` becomes `previous` only if it reached health and was not rejected. It waits up to 10 minutes of awake time for health to report the new build, then removes payloads other than `current` and `previous`. A failed check deletes the staging directory and leaves the running service alone. A payload that does not reach health is rejected and the service goes back to the build before it, as below. It refuses while `service.hold` or `update.hold` exists or an app update is staged. While it runs, the menu shows its progress. Afterwards it shows only a failure, or a warning if removing older payloads failed, as a short line; choosing it shows the full message. On success, the build line at the end of **Settings** shows the new service build.

A Mac following the edge feed ([releases.md](../operations/releases.md#edge-builds)) with both **Check for Updates Automatically** and **Download and Install Updates Automatically** on does the same by itself, without asking. It checks whether `service-payload.json` has changed about once a minute, and installs a payload that passes every check above. It makes no check while an app update is being checked for, downloaded or staged, and stops before switching if one begins meanwhile; the edge feed's own check waits for a payload install in progress. Nothing is shown when there is nothing to install: no payload is published, the service is already up to date, or the payload needs a newer app, which arrives as an app update. While a backup of `timeline.db` runs, the install waits, checking about once a minute until it finishes, because a restart would waste the work it has done. The menu says so. After an hour of waiting, the install goes ahead anyway. It does not wait if the service is not answering or is too old to report a running backup, and neither **Install Service Update…** nor an app update waits. A refusal because of a hold or a staged app update is retried later, as is a failed install. A failure shows in the menu, without an alert, until the next install starts. Each retry waits twice as long as the last, up to an hour. A build that was rejected stays rejected: the next one published replaces it. If Timeline quits while a new build has not yet reported health, the next install, manual or automatic, first finishes that wait, rejecting the build if it does not report health; a Mac that installs automatically does so as soon as Timeline opens, even offline. A build switched to but never started is started first. The restart can come in the middle of any other sync, as an app update's can, and interrupts it, as any restart does. A build whose migrations take longer than the 10-minute wait is rejected and its service restarted mid-migration, onto older JavaScript, as with **Install Service Update…** but with nobody watching. With either setting off, nothing offers you a payload: use **Install Service Update…**.

To install one by hand instead, from an updated checkout with `VITE_MAPTILER_API_KEY` in `web/.env`, first switch off **Download and Install Updates Automatically** on an edge Mac, so an automatic install cannot switch `current` at the same time or replace your build with a newer published one:

```bash
(
  set -euo pipefail
  app_build="$(defaults read ~/Applications/Timeline.app/Contents/Info CFBundleVersion)"
  bun run build:service --payload --requires-app-build "$app_build"
  build="$(./scripts/print-build-number.sh)"
  payloads="$HOME/.local/share/timeline/service-payloads"
  mkdir -p "$payloads"
  rm -rf "$payloads/$build"
  cp -R dist/timeline-service-payload "$payloads/$build"
  old="$(readlink "$payloads/current" || true)"
  if [ -n "$old" ] && [ "$old" != "$build" ]; then ln -sfn "$old" "$payloads/previous"; fi
  ln -sfn "$build" "$payloads/current"
  launchctl kickstart -k "gui/$(id -u)/dev.incognitojam.timeline-service"
  for _ in $(seq 120); do curl -fsS http://127.0.0.1:3001/api/health && break; sleep 1; done
  echo; echo "expected build $build"
)
```

The health reply's `version.build` should match the expected build. At every start the service runs `current` if its build is newer than the app's and the app is at least the build it requires, and otherwise the bundled copy. `~/Library/Logs/timeline/service-payloads.log` records each start's choice and why other payloads were passed over, with a UTC timestamp. It also records each install by the app: the switch to a new build and how long it took to report health, a check that found nothing newer to install, and any wait, failure or rejection. Its lines hold build numbers, outcomes and timings only. The menu's **Settings** submenu shows the service build while it differs from the app's. A payload that is started three times without becoming healthy is marked with a `.rejected` file, and the service falls back to `previous`, then to the bundled copy. Falling back runs older JavaScript against a database the newer one may already have migrated. The bundled copy is as old as the installed app, so it can be many updates behind. An app update that reaches the payload's build retires it. To go back to the bundled service, reject the current payload and remove `previous`. Keep `current`: it is what stops a Mac that installs payloads automatically from installing the same build again.

```bash
payloads="$HOME/.local/share/timeline/service-payloads"
[ -e "$payloads/current" ] && touch "$payloads/current/.rejected"
rm -f "$payloads/previous"
launchctl kickstart -k "gui/$(id -u)/dev.incognitojam.timeline-service"
```

## Troubleshooting

If a newly installed bundle cannot start, stop the service under a maintenance
hold, restore the previous app, then relaunch it:

```bash
touch ~/.local/share/timeline/service.hold
launchctl bootout gui/$(id -u)/dev.incognitojam.timeline-service 2>/dev/null || true
osascript -e 'tell application id "com.incognitojam.timeline" to quit'
mv ~/Applications/Timeline.app ~/Applications/Timeline.app.failed
mv ~/Applications/Timeline.app.previous ~/Applications/Timeline.app
rm ~/.local/share/timeline/service.hold
open ~/Applications/Timeline.app
```

If you need to roll back after the app migrates an older user LaunchAgent, the
renamed `.migrated` plist is the safety net. Quit Timeline, disable or remove
Timeline in System Settings -> General -> Login Items, then restore and load the
old plist:

```bash
launchctl bootout gui/$(id -u)/dev.incognitojam.timeline-service 2>/dev/null || true
mv ~/Library/LaunchAgents/dev.incognitojam.timeline-service.plist.migrated \
  ~/Library/LaunchAgents/dev.incognitojam.timeline-service.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.incognitojam.timeline-service.plist
```
