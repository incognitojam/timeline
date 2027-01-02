# Data sources

| Source | Data | Import |
|--------|------|--------|
| Facebook | Messages, posts | File export |
| Instagram | Messages | File export |
| Discord | DMs, group chats, servers | API sync |
| Skype | Messages | File export |
| LinkedIn | Messages, connections | File export |
| [Gmail](#gmail) | Recent threads you sent mail in | Read-only API preview |
| Google Chat | Messages | Takeout |
| Google Messages | SMS, MMS, RCS | Live sync |
| WhatsApp | Text messages, reactions and one-to-one calls | Encrypted Android backup |
| SMS/Calls | Texts, call logs (stored as source `phone`) | SMS Backup & Restore app |
| Reddit | Posts, comments, messages | File export |
| Spotify | Listening history | File export + API sync |
| Jellyfin | Playback Reporting sessions and reconstructed video plays | API sync and activity-log JSON Lines export |
| Trakt | Watch history | API sync |
| YouTube | Watch history, likes, searches | Takeout |
| Steam | Games, playtime, achievements | API sync |
| Google Search | Searches and visited results | Takeout |
| Chrome | Browsing history | Takeout |
| Google Play Store | App installs | Takeout |
| Google Calendar | Events | Takeout |
| Google Keep | Notes | Takeout |
| Google Location | Place visits, transit (both stored as source `google-location`) | Takeout / Timeline.json |
| Swarm | Check-ins | API sync |
| comma.ai | Drive times, distances and route outlines | API sync |
| Google Fit | Activity | Takeout |
| Fitbit | Sleep, readiness, stress, HRV | Takeout |
| Google Health | Sleep, HRV, heart rate, SpO2, activity, workouts, weight | API sync |
| Thriva | Blood test biomarkers | API sync |
| Monzo | Transactions | API sync |
| Amex | Transactions | CSV export |
| Any other bank | Transactions | CSV export or PDF statements |
| GitHub | Issues, PRs, comments, reviews, stars, forks | API sync / export |
| WakaTime | Coding sessions | API sync / export |
| Claude, ChatGPT | Chat history | File export |
| Claude Code, Codex, OpenCode, Conductor, T3 Code | Agent sessions | Local files |
| Remote agents | Claude Code and Codex sessions from another machine | SSH pull |
| Amp | Agent sessions | API sync |
| Minecraft | Chat, joins, advancements | Server logs |
| MacBook screen recall | OCR'd screen captures | Timeline.app |

File exports are imported by dropping them into an inbox source's folder, or by running a parser directly from a checkout: `bun run src/platforms/<platform>/parser.ts`. API and local-file sources sync on the schedule set on the web app's **Sync** page. The sections below cover sources that need credentials or extra setup.

### Inbox sources

When the archive is empty, **Start your timeline** offers Spotify Extended Streaming History (ZIP), Google Timeline (JSON) and SMS Backup & Restore (XML). Select the export, choose one file, check **Account label** and select **Import file**. Leave Spotify exports zipped. Timeline creates a watched folder and links to the most recent day with imported events. For later exports, open **Sync** and select **Import** on the saved source.

Google Timeline accepts JSON files up to 512 MiB. Android sharing is limited to files under 128 MiB. For larger exports, choose the file directly in Timeline.

If you also use [Spotify sync](#spotify-setup), use its exact account label to avoid duplicate plays. Timeline suggests the saved label when available. If sync has already added plays, add a watched folder in **Sync** using the **Spotify Extended Streaming History** parser.

For other exports or to manage the folder yourself, open **Sync → Add source → Add watched folder**. Enter a name and folder, choose the matching parser and account, then select **Add source**. You can set file patterns under **Advanced** or choose **From rclone** to pull files from a remote. A change applies as soon as it is saved, with no restart. A source keeps its name, because its import history and upload tokens refer to it, and keeps its account once it has imported a file, so later files never land under a second account; add another source instead. A bank account is the exception: its name is only a label, so you can [change it at any time](#bank-statements). A source's folder is always a folder in `[inbox].base_path`, given by its name, for local and rclone sources alike: uploads write into the folder, archiving moves files out of it, and an rclone pull removes files the remote lacks, so a folder set here is one the inbox owns. It can't be another source's folder, or the archive, data or media folder if one of those is in the inbox. A source copied from `config.toml` keeps its folder, wherever it is, until you give it a folder name; switching it between local and rclone needs one too. When `[inbox].archive_path` is set and the folder already holds matching files, saving says how many will be imported and moved to the archive, and asks first.

`[inbox].base_path`, `archive_path` and `watch_enabled` stay in `config.toml`, and the Sync page shows them. Sources that were configured under `[inbox.sources.*]` in `config.toml` are copied into Timeline's database the first time the service starts, and those sections are ignored from then on: the Sync page says so until you delete them. If that copy fails, the service keeps using the sections and tries again at the next start.

### Upload from a tailnet device

Enable the inbox watcher, configure `[inbox].archive_path`, and give the source an existing dedicated local directory, a token-eligible parser and a fixed account if the parser uses one. Use a local source outside every other configured source directory and a fresh filename for each export. Create a token on the service host and store its one-time output on the uploading device:

```sh
timeline-service upload-token create --label test-phone --source calls --tailnet-login phone@example.com
timeline-service upload-token list
timeline-service upload-token revoke test-phone
```

Repeat `--source` for additional sources. Before revocation, use the token in the Authorization header (here `TIMELINE_URL` is the host’s tailnet HTTPS URL):

```sh
curl --fail -H "Authorization: Bearer ${UPLOAD_TOKEN}" "${TIMELINE_URL}/api/upload/whoami"
curl --fail -H "Authorization: Bearer ${UPLOAD_TOKEN}" -F source=calls -F file=@calls.xml "${TIMELINE_URL}/api/inbox/upload"
curl --fail -H "Authorization: Bearer ${UPLOAD_TOKEN}" -T calls.xml "${TIMELINE_URL}/api/inbox/upload/calls/calls.xml"
```

Uploads must match the source’s filename patterns. A form upload is limited to 5 MiB. The `PUT` form streams the file to disk and takes up to 100 MiB, or 1 GiB for a source with the **WhatsApp encrypted backup** parser, which takes only `.crypt15` files whatever its patterns; it needs a `Content-Length`, which `curl -T` sends, and is refused as `insufficient_storage` when it would leave less than 10 GiB free on the inbox's disk. Each token is limited to 120 requests per hour, whichever form they use. The service trusts the pinned login header only from loopback, where Tailscale Serve is the expected proxy. Public Funnel requests and tagged devices have no identity header and are refused. A local process holding a token can forge the header, which is accepted because the service host is trusted with the databases.

#### Companion app

On Android 13 or later, install [Obtainium](https://obtainium.imranr.dev/) and [add Timeline Companion](https://apps.obtainium.imranr.dev/redirect?r=obtainium%3A%2F%2Fapp%2F%257B%2522id%2522%253A%2522dev.incognitojam.timeline.companion%2522%252C%2522url%2522%253A%2522https%253A%252F%252Fgithub.com%252Fincognitojam%252Ftimeline%2522%252C%2522author%2522%253A%2522incognitojam%2522%252C%2522name%2522%253A%2522Timeline%2520Companion%2522%252C%2522additionalSettings%2522%253A%2522%257B%255C%2522includePrereleases%255C%2522%253Atrue%252C%255C%2522fallbackToOlderReleases%255C%2522%253Atrue%252C%255C%2522filterReleaseTitlesByRegEx%255C%2522%253A%255C%2522%255ETimeline%2520Companion%2520%255B0-9%255D%252B%2524%255C%2522%252C%255C%2522sortMethodChoice%255C%2522%253A%255C%2522date%255C%2522%257D%2522%257D). Confirm the import, refresh, then install or update through Obtainium. If you already use the companion and Android refuses the update, keep the installed copy and check the signing key before proceeding. Uninstalling clears setup and upload history.

The link tracks this repository’s GitHub prereleases with titles matching `^Timeline Companion [0-9]+$`. If adding the repository manually, include prereleases, enable fallback to older releases so a Mac release won’t hide the APK, and keep **Sort method** on **Release date**. If you added the app before this link sorted by date, change **Sort method** to **Release date** under **Additional options**. If an older APK has dropped out of Obtainium’s release list, find it under [companion releases](https://github.com/incognitojam/timeline/releases?q=android-). Once Obtainium has installed an update, you can enable its background silent installs. Android may still ask for confirmation.

Open the companion once after updating. On successful connection checks and uploads the release app reports its build number. On the host, `upload-token list` shows `companion_build` alongside `last_used_at` for the last successful request per token. A blank build means the client didn't report a valid number. This is self-reported, and a shared token shows only the last client. On an edge Mac the service can start recording builds before the bundled command gains this field in the next app update.

The Android app in [`tools/timeline-android`](../../tools/timeline-android/README.md) uploads Cube ACR recordings (see [Call recordings Setup](#call-recordings-setup)), the phone's call log and WhatsApp's backup. On the **Sync** page, under **Add source → Add watched folder**, add these sources with files arriving **In the folder**; the app sends to these names:
- `phone-recordings`, with the **Cube ACR call recordings** parser, an account such as `personal`, and the folder `phone-recordings`.
- `phone-calls`, with the **SMS Backup & Restore** parser, the folder `phone-calls`, and the account this phone's earlier call imports used, which the field suggests among the accounts of existing `phone` calls; for a first import, any account such as `personal`. Under a different account, every call the log still holds is imported a second time, and you appear as a different person in them.
- `whatsapp`, if you want the app to send WhatsApp's backup, set up as [WhatsApp Setup](#whatsapp-setup) describes, with the folder `whatsapp`. If you already import backups through a source with another name, add this one beside it with the same account, since that is your own identity in the messages; a source can't be renamed.

Then create a token with `--source phone-recordings --source phone-calls`, plus `--source whatsapp` for the backup, and the login the phone uses on the tailnet. The service makes each source's folder a moment after it is saved; until then the command says the source is not token eligible. A token can't gain sources later, so one made for recordings alone means creating a new one under a new label, then revoking the old one. Without `phone-calls`, the app keeps uploading recordings and lists the call log as refused. In the app, enter the host's tailnet HTTPS URL (`https://<node>.ts.net`). Copy the token and tap **Paste token**, which saves it without surrounding spaces and clears the clipboard, or tap **Edit token** to type it. The screen shows only the token's last four characters, and changes it only through those buttons, after asking before a paste replaces a saved one. Tap **Pick Cube folder** and choose the folder Cube saves recordings in, then tap **Upload now** with Tailscale connected.

For WhatsApp, tap **Pick WhatsApp folder**. The picker opens at `Android/media/com.whatsapp/WhatsApp/Databases`; tap **Use this folder** and **Allow**. That grants the app that folder only, and the grant lasts across restarts and app updates. Tap **Upload now** to check WhatsApp alongside calls and Cube recordings. This also works with only a WhatsApp folder selected. WhatsApp itself creates the backup. The companion looks for the local `msgstore.db.crypt15`, so a manual backup only helps if WhatsApp updates that file.

After you open the updated app, Android schedules checks about every 15 minutes when the battery isn't low. Automatic checks and **Upload now** can send up to 5 MiB per backup over mobile data. Larger backups wait for an unmetered network. **Upload WhatsApp backup** sends just WhatsApp and lets you send a larger backup over mobile data. Keep the app open until a manual upload ends. Force-stopping the app pauses checks until you open it again. If Android delays checks, set **App info → App battery usage → Unrestricted**. The companion backs off and retries when the host is unreachable and observes the token's rate limit.

For an earlier check, find **Notification access** in Android settings and allow **Timeline Companion**. This optional permission is broad. Android can deliver notifications from other apps too. The companion ignores other apps, checks WhatsApp’s backup channel and ongoing flag, and never reads message text or saves notifications. When the backup notification ends, the companion asks Android to check the folder about 20 seconds later. Android may delay the check. WhatsApp may show no notification while its backup screen is open. The usual periodic checks and mobile data limits still apply. You can turn off notification access at any time.

The WhatsApp section shows when the phone last wrote the backup, when the companion checked it and when Timeline accepted it. While the app is open, its connection check asks Timeline to confirm the import of the exact encrypted file. It checks again after a short delay if the import is still pending. Tap **Upload now** to refresh an unconfirmed import without resending an unchanged backup. If that persists, look for errors in **Sync** and check that the host is up to date. The companion skips a file with the same size and modification time as the last accepted upload, even if import failed.

If WhatsApp rewrites the backup during upload and the checksum fails, the companion stops before sending the last bytes. Only the host needs the key, as [WhatsApp Setup](#whatsapp-setup) describes. Each new backup is named for its write time in UTC and kept in full in the inbox archive.

Instead of typing the address and token, you can scan them from a QR code with the phone's camera. Create the code in your own terminal on the service host. It needs `qrencode` (`brew install qrencode`):

```sh
token=$(timeline-service upload-token create --label pixel --source phone-recordings --source phone-calls --tailnet-login phone@example.com) &&
  [ -n "$token" ] &&
  printf '%s' "timeline-companion://setup?url=https://<node>.ts.net&token=${token}" | qrencode -t ansiutf8
unset token
```

`printf` is built into the shell, so the token reaches `qrencode` on its input and never appears in a process listing. The code holds the token, so after scanning clear the terminal and its scrollback (⌘K in Terminal), and don't photograph or share it. When asked, open the link in Timeline Companion only. Android hands the link, token included, to whichever app is set to open it. The app shows the host from a link and asks before using it.

The first line of the screen shows whether the app can reach Timeline. It checks each time the app is opened, at most once every few minutes once it has connected, and again after a pass uploads something while it shows a problem:
- **Can't find the host:** Tailscale is usually off on the phone, or the address is mistyped.
- **Public address reached:** the phone reached Timeline's public Funnel address instead of the tailnet, which also means Tailscale is off.
- **Can't reach the Mac:** the Mac is asleep, or Remote Access is off.
- **Token not recognised or refused:** the token is wrong or revoked, or the phone uses a different tailnet login.

Each check counts toward the token's hourly limit.

The app uploads only `.amr` files that have not been modified for two minutes and still have the same size and modification time when it looks again a few seconds later, since a half-written upload would hold the finished recording's name. It remembers each file the service accepted at that address, by name, size and modification time, and does not send it again. Each file is listed with its result:

- **uploaded**: the service accepted it.
- **still being written**: it changed too recently; a later pass sends it.
- **too large**: the file is over 100 MiB, or it is over 5 MiB and the service doesn't yet have the streamed upload described in [Upload from a tailnet device](#upload-from-a-tailnet-device). Files over 5 MiB are streamed; the others go as a form upload.
- **conflict**: the service refused it as `filename_in_use`.
- **error**: anything else, with the service's reply, or a name with a quote or line break, which an upload cannot carry. A refusal that is not about the file, such as a rejected token, the rate limit or an unreachable host, stops the pass.

The first **Upload now** asks for access to the call log. Each pass then sends the call log before any recording, so a recording named after a saved contact finds its call. It sends a `calls-<time>.xml` file in SMS Backup & Restore's format only when there are calls newer than the last one accepted. Each file also repeats the day before that call, since Android can add a row late; rows already imported are skipped. If access is refused, recordings still go, and the pass lists the call log as not allowed. To allow it later, use App info → Permissions → Call logs. Android keeps a limited call history, so older calls come only from past SMS Backup & Restore exports.

After the first **Upload now**, the app also runs the same pass in the background while the phone has a network: about two and a half minutes after the phone's call log changes, and about every 15 minutes, including after a restart. The wait after a call covers the two minutes a recording must be left alone, and calls close together can share a pass. If a recording is still being written by then, the app looks once more a few minutes later and otherwise leaves it to the 15-minute pass.

Passes after a call need access to the call log. A call that isn't in the phone's call log, such as a WhatsApp call, waits for the 15-minute pass. After a phone restart, passes after a call resume with the first 15-minute pass or when you open the app. Android may hold back background passes for an app that is rarely opened or while the phone is idle, sometimes for hours, so set the app's battery usage to **Unrestricted** (App info → App battery usage). The screen shows the last pass, manual or background, and the state of background uploads:

- An unreachable host or an unexpected reply is retried after 5 minutes, then at growing intervals.
- When the token's hourly limit is reached, background passes wait until the time the service names.
- A refusal (`401` or `403`, such as a revoked token or the wrong tailnet login) stops background passes until **Upload now** gets past it. The last pass shows the service's reason.

## Credentials and settings

Most API source credentials live in `~/.config/timeline/`. Exceptions: WakaTime uses `~/.wakatime.cfg`, Trakt supports env vars. Command-line OAuth2 sign-ins use redirect URI `http://127.0.0.1:8742/callback`.

Open a source under **Sync** in the web app. **Overview** shows the schedule,
stats and run history. Use **Settings** to edit the schedule, credentials and
source options. **Maintenance** appears only for sources with extra tools.
Timeline stores schedules and source settings in `app-state.db`.
The `[sync.*]` TOML examples below are only for bootstrapping a new installation:
the service imports them when `sync_sources` is empty, then ignores any remaining
TOML source sections. Remove those sections after checking the imported settings.

## Discord Setup

Discord syncs messages directly via the Discord API (user token). DMs and group chats are discovered automatically; guild channels require explicit configuration.

1. Get your Discord user token (from browser DevTools or Discord client)
2. Set the `DISCORD_TOKEN` environment variable in `~/.config/timeline/env`
3. Before the first service startup, bootstrap guild settings in `config.toml`.
   The Sync page can change only each server's `sync` later:
   ```toml
   [sync.discord]
   interval = "30m"

   [sync.discord.guilds.GUILD_ID]
   name = "Friend Server"
   mode = "full"          # sync all messages
   sync = "frequent"      # also check every couple of minutes (see Server pass)

   [sync.discord.guilds.GUILD_ID_2]
   name = "Large Community"
   mode = "sparse"        # only your messages + context
   ```
   Once imported into `app-state.db`, later edits to `config.toml` are ignored. Choose a
   server's sync frequency and day timeline visibility under **Sync → Discord → Settings → Servers**.
4. Bootstrap sync state from existing data (optional, for migration):
   ```bash
   bun run src/platforms/discord/scripts/bootstrap-state.ts
   ```
5. Generate guild config from discord-chat DB (optional, for migration):
   ```bash
   bun run src/platforms/discord/scripts/generate-config.ts
   ```

**Guild settings:**
- `mode = "full"` - Fetches all messages in all channels and threads. Best for small friend servers.
- `mode = "sparse"` - Fetches your messages and surrounding context. After you post, regular Discord syncs keep checking that channel for up to three days or 100 following messages, whichever comes first. This includes nearby conversation as well as direct replies. Best for large community servers.
- `exclude_channels` - Skip listed channels and their threads. In sparse mode this also skips your own posts there. Removing an exclusion doesn't backfill skipped posts.
- `sync` - How often to sync a server:
  - `normal` (the default) - With the full Discord sync.
  - `frequent` - Also checked every couple of minutes by the server pass below. `full` servers only.
  - `off` - Not synced and no Refresh button; everything already synced stays. Reactions on messages synced before it was turned off keep updating for up to a week, as they age past the rescan tiers. Turning it back on catches up on the messages sent meanwhile.
- `skip_discovery = true` - Skip thread discovery for guilds where you don't care about threads.

**Day timeline** defaults to **All conversations**. **When I post** keeps the whole conversation card for a channel or thread when you sent a message in that exchange. Mentions and reactions alone don't count. **Never** hides that server's cards. The shortcut applies **When I post** once to Normal servers that still show all conversations. To reveal hidden cards for a day, open **Filter sources** and select **Include hidden Discord chats** under **This day only**. These preferences leave sync, search and direct messages unchanged.

**Data synced:**
- DM and group messages (auto-discovered)
- Guild text channels and threads (configured guilds only)
- Attachments downloaded with fresh CDN URLs
- Reactions with user info
- Incremental sync via per-channel snowflake cursors

**Discord request limits** apply across full sync, DM checks, server checks and conversation refreshes. A rate limit (HTTP 429) stops the current sync and pauses new requests for the longest wait Discord specifies. The next scheduled sync after the pause continues from saved progress. If Discord rejects the account credential (HTTP 401), subsequent jobs report the error locally without sending another request. A channel permission error (HTTP 403) doesn't block the whole account.

Bot access checks and reaction backfills share a separate pause. They stop together if Discord rejects the bot token. Replacing it clears the rejection but preserves any rate limit. The worker keeps these pauses in memory. If Discord gives no usable retry time, requests stay paused until the worker restarts, which clears all shared pauses. These safeguards don't prevent sign-outs or remove the [risk of automating a personal Discord account](https://support.discord.com/hc/en-us/articles/115002192352-Automated-User-Accounts-Self-Bots).

**DM pass (`discord-dms`):** Off until you open **Sync → Discord DMs → Settings**, turn on automatic sync and save. Every 2 minutes by default (edit its interval there), it lists your DMs and group DMs and fetches new messages. After saving new messages, it makes one more request per conversation active in the last 20 minutes to recheck up to 50 stored messages from the past 7 days. Timeline picks up edits, changed reactions and poll counts. It checks missing messages individually before marking them deleted. Discord lists reaction authors separately for each emoji, so changed counts can add requests. On a Mac, Timeline checks the Discord app’s local cache for conversation IDs, names, recipients and latest message IDs. These details stay on the Mac. Timeline fetches messages from Discord as usual. It asks Discord for the listing if the signed-in account’s cache is unavailable, unfamiliar, missing needed DM details or has received no messages in the last 15 minutes. Once all conversations are quiet, a local check makes no requests after the initial account check.

The pass starts after the first full Discord sync. It runs beside other syncs and waits for them before storing changes. It skips its turn during a full Discord sync. If Discord denies access during a recheck, the pass skips that conversation. If fetching a page fails, it stops rechecking and saves the changes already found. If fetching new messages fails or Discord rate limits the pass, it waits twice its interval, doubling up to 30 minutes. A longer shared cooldown still applies. Quiet passes fold into one row an hour in the sync history, shown as "No changes" with how many times it checked.

The full sync still handles hidden DMs and rechecks messages at 1 hour, 6 hours, 24 hours and 7 days.

**Server pass (`discord-servers`):** The DM pass for servers set to `frequent`: off until you turn on automatic sync on **Discord Servers**, every 2 minutes by default, and it waits, skips and backs off the same way. It uses the same local check and fallback as the DM pass. The Discord app’s channel and thread listings stay on the Mac. After a server’s first full sync, the local check can pick up new and revived threads on the next pass. When asking Discord instead, Timeline lists each frequent server’s channels. Either way, it asks Discord about up to six known threads across those servers, most recent first, every pass for 30 minutes after their last synced message and about every 10 minutes for the rest of a day. The full sync still picks up new channels, missed threads, reaction updates and edits on older messages.

**Refreshing one conversation:** A DM, a group DM, or a channel or thread in a `full` server that the full sync has already collected has a Refresh button in its header. It fetches that conversation's new messages, up to 500 a click (the result says when more remain), with their attachments, and moves only that conversation's cursor. A quiet refresh is one request (two after a restart). It waits behind a sync that is already running, such as a full Discord sync (the button says "Queued"), and does not count as a full sync. Refresh only fetches new messages. The DM pass and full sync check DMs for edits and reactions. Only the full sync checks server messages for those changes. Conversations the full sync hasn't collected yet, excluded channels, servers with `sync = "off"`, threads in servers with `skip_discovery`, channels in `sparse` servers (reading every new message there would collect the whole channel), and conversations only in exports have no Refresh button.

**Older reaction authors:** Use only where authorized under [Discord’s Developer Policy](https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy). Under **Sync → Discord → Maintenance**, choose **Set bot token** over HTTPS. Timeline saves it on the host outside Timeline backups. Choose a server to check bot access with Discord. If needed, choose **Add bot to server**, approve View Channel and Read Message History in Discord, then **Check again**. Channel overrides and private thread membership can still limit access.

Check that you have a recent backup and test one channel first. Choose a synced channel or thread by name, or paste its ID. The list comes from Timeline’s local history, most recently active first. Threads under excluded parent channels can appear in the preview. Timeline checks each thread’s parent with Discord during the run and skips those threads. **Preview** counts missing reaction lists locally for messages older than a week, up to midnight UTC. DMs, deleted messages and existing lists (even empty ones) are skipped. The request estimate allows for both normal and Super Reactions. Pagination and retries can add requests. To widen the preview, explicitly select **All channels and threads**.

The run continues if you leave the page. **Stop** keeps completed lists. Preview again after stopping or a service restart to resume. Use **Remove** to forget the token, then remove the bot from Discord. Timeline records who still reacts and when it checked, not when they reacted. A changed count, missing permission or edit may leave a list unresolved. Even with the same count, the people may have changed.

**Account name:** Auto-detected from the Discord API on first sync (uses your Discord username). No manual configuration needed.

**Sync state:** Stored under `discord-api` key in app-state.db. Tracks channel cursors, known DM channels (including hidden/closed ones), sparse guild cursors, and thread discovery progress.

### Discord messages in Search

In **Keyword** or **Semantic** search, choose **Show context** under a Discord message. Timeline shows the original message it replied to when available, up to three direct replies from the next 100 events in that conversation, and up to three nearby messages on either side within 30 minutes. Nearby messages can be about a different topic. Select a message to jump to it in the conversation.

### Follow a conversation in T3 Code

Ask the [agent in the receiving T3 chat](mcp.md#conversation-follows) to follow a conversation or [new events by filter](mcp.md#conversation-follows), list its follows or stop one. For email, see [Gmail](#gmail).

Timeline needs authenticated web access, an enabled scheduler and a [local T3 Code connection](mcp.md#personal-chat-workspaces-on-the-mac). You can connect without adding any projects. For a chat on another machine, enable linked environments and link that machine from T3 on the Timeline host. The link must allow sending to the chat. Renew expired links there. Timeline retries temporary outages and keeps the destination fixed across renames. Archiving or moving the chat prevents delivery to the original destination.

In **Messages**, open a WhatsApp chat or group, a Google Messages conversation or a synced Discord conversation, then **Info → T3 Code → Follow**. Choose a project by its name and icon, then choose an existing chat. In either list, type the start of a name to jump to it. Check both selections before choosing **Start following**. The chat doesn't need Timeline MCP, and its access stays unchanged. A follow sends messages posted after it starts, plus any from the 24 hours before it that Timeline collects later.

Timeline queues each batch as a new turn, even when the chat is busy. If you disconnect T3, delivery pauses. Reconnecting to the same environment resumes pending deliveries unless T3 never confirmed the last send. In that case, check the chat, then stop and restart following. This skips the uncertain batch and any messages received during the pause. T3 recognizes retries within the same connection and machine link. Check the chat for duplicates if you replace a link during a send.

**Settings → T3 Code → Following** groups conversation and filter follows by receiving chat. **Stop following** in an update opens this page and highlights the matching row. Check the chat and press **Stop**. You can also stop a chat or add another in **Info → T3 Code**. For links that work across devices, set `[server].public_url` to Timeline’s private HTTPS address. Otherwise Timeline uses the HTTPS address where you started following, or gives directions if none is available. Stopping prevents new sends. An update already in flight may still arrive. Stripped backups omit follows.

Discord webhook delivery has ended. For an old webhook follow, press **Stop** in Info, retire the task in T3 and start a new follow.

**WhatsApp.** Follow a direct chat or group with WhatsApp for Mac sync or the backup inbox enabled. Timeline checks every minute for new texts, including yours. With only the nightly phone backup, updates arrive once a day. A backup can fill in messages the Mac missed without repeating ones it already delivered. The chat and its AI provider receive the conversation and sender names with phone numbers hidden, times, which messages are yours and the text as written. Each batch can use AI credits. Older history, calls, files, reactions and messages from hidden contacts stay out. Following pauses if you hide a direct contact or the phone backup reports that disappearing messages are on.

**Google Messages.** You can follow a one-to-one or group conversation with sync enabled, provided it belongs only to the paired account and is outside Spam & blocked. A follow covers all phone threads grouped in that Timeline conversation. The newest message’s thread determines whether delivery is paused. Each message must also come from an allowed folder on its own thread. Delivery is one-way through the local connection. Timeline cannot send texts back. Every minute, Timeline checks for new messages, including those a later sync picks up. The chat and its AI provider receive the conversation name, sender names, which messages are yours, times and text. Each batch can use AI credits. Timeline keeps business names such as ExampleShop and O2, hides phone numbers in sender and conversation names, and shares message text as written. **If the conversation receives sign-in codes, the chat gets those codes too.** Messages without text get a placeholder. Older history, hidden contacts’ messages, attachments, reactions and quoted replies stay out.

**Discord.** Choose a synced DM or group DM, or a server channel or thread covered by full Discord sync. Hiding a participant pauses the whole DM or group DM. A channel follow excludes its threads. Sparse servers and conversations stored under multiple accounts are unavailable. For a single topic in a busy channel, follow a dedicated thread.

Timeline checks every minute for new posts first stored by Discord sync. It sends at most one batch of ten per conversation each minute, so busy conversations can fall behind. Posts first added from an export stay out even if Discord later reports the same message. Following makes no extra Discord requests. The DM and server passes can deliver messages between full syncs, including replies in threads of frequent servers. Each batch starts an AI turn and can use credits. The chat and its AI provider receive Discord usernames, linked contact names, times and message text, including links. DMs include the conversation name and mark your replies. Unnamed groups use the recipients’ names. DM updates skip system notices such as pins, membership changes and group renames. Server posts include the server and channel names and mark your posts if your Discord identity is linked to your own contact. For a thread, the chat gets its name and, if available, its parent channel’s name. Older history, calls, files, reactions, quoted reply context and posts from hidden contacts stay out. Posts without text get a placeholder.

## Amp Setup

Amp syncs threads from the Amp server via the same authenticated API surface used by the Amp CLI. It no longer depends on local thread files.

1. Get an Amp API key from a logged-in development machine. The CLI stores it in `~/.local/share/amp/secrets.json` under the `apiKey@https://ampcode.com/` key.
2. Put the key on the Timeline machine, either as `AMP_API_KEY` in the service environment or in a copied secrets file readable by the `timeline` user.
3. Open **Sync → Amp → Settings** in the web app, set **Import mode** to `api`, optionally
   set a stable account name or secrets-file path, choose an interval, and enable
   the source.

**Data synced:**
- User and assistant messages
- Tool calls/results, thinking blocks, image and compaction-summary blocks in `raw_data`
- Workspace/project metadata when present

**Incremental sync:** The source lists thread summaries, fetches changed threads, and stores thread fingerprints in `app-state.db` under the `amp` sync state key.

## AI activity on the day timeline

Open **Filter sources → AI activity** to choose a view for each source. Your choices apply in this browser and leave sync, search and summaries unchanged. Hiding a source and showing it again keeps its previous view.

- **Projects only** groups coding threads by project name within each source account. Folders with the same name can share a card. Threads without a known project stay off the timeline. Expand a card to see thread titles, then select a thread to open the conversation.
- **Top-level threads** in T3 Code keeps individual titles visible and leaves out known child threads, including delegated tasks and forks.
- **Selected projects** in Claude shows project cards only for the projects you check. Timeline uses the [project links from your import](#claude-category-exports). Unassigned chats, memories and standalone project records stay off the day timeline.

Following a link to a filtered chat lets you open that thread without changing your filters. Project cards stay collapsed until you open them, even when highlighted.

In T3 Code, Codex and Claude Code conversations, expand an activity row to inspect tool calls and results between messages. Links to individual calls open the matching row. In the full conversation, **Open in T3** asks the installed T3 Code app to open the original thread when sync has identified its environment. Timeline can still display the saved conversation without the app.

## Remote agents Setup

The **Remote agents** source pulls Claude Code (`~/.claude/projects`) and Codex (`~/.codex/sessions`) logs from another machine over SSH and imports them with the same parsers as the local sources. It uses rsync on both machines and bubblewrap (`bwrap`) on the remote one, which must be Linux.

1. On the remote machine, install the forced-command wrapper: `install -m 755 tools/timeline-export/timeline-export ~/.local/bin/timeline-export`.
2. In the web app, open **Sync → Remote Agents → Settings**, set **SSH target** (`user@host`), an **Account** such as `alice@host`, and save. The account is your usual identity plus the machine name, so its sessions stay distinct from the Timeline host's own (`alice`). Use one account per machine and keep it: it is part of each event's identity, so changing it imports everything again under the new name.
3. Under **SSH connection**, choose **Generate key**. Timeline keeps the private key in `remote-agents/` next to `timeline.db` and shows only the line to append to the remote machine's `~/.ssh/authorized_keys`. That line restricts the key to `timeline-export`, which answers a probe and serves read-only rsync of the allow-listed targets from a sandbox that can see only the target directory.
4. Choose **Test connection**, check the host key fingerprint against the remote machine (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`), then **Trust host and test**. Timeline pins the key in its own `known_hosts` and lists the targets the host can serve. If the remote machine's host key later changes, for example after a reinstall, runs fail until you confirm the new fingerprint the same way.
5. Enable the source and choose an interval.

Each run probes the host first. A sleeping or offline host is recorded as a deferred run until the last successful pull is older than **Max staleness (hours)** (24 by default); after that, and for any other problem such as a missing or refused key, an untrusted host key, or a missing target directory, the run fails. Mirrors live under `remote-agents/mirror/<host>/` and follow deletions on the remote machine; events already imported stay in the database.

## Monzo Setup

Monzo uses OAuth2 (not file exports) and requires special setup:

1. Create an app at https://developers.monzo.com/ with redirect URI `http://127.0.0.1:8742/callback`
2. Run
   `~/Applications/Timeline.app/Contents/Resources/timeline-service/bin/timeline-service monzo auth`
   on the host (or `bun run src/platforms/monzo/parser.ts auth` from a development
   checkout) — enter client ID/secret when prompted, approve in browser + Monzo app
3. **Within 5 minutes**, run sync to get full transaction history (after 5 mins, only last 90 days)

After that, each sync reads from a week before the newest transaction it has, or from an older transaction still pending in the last 30 days, and updates transactions Monzo has changed since, such as a payment that settled or was recategorised.

Monzo Flex accounts appear as `uk_monzo_flex` type but individual Flex backing loans have restricted API access.

## Bank statements

Timeline imports transactions from any bank's CSV export, including midata files, or from its PDF statements. Prefer the CSV when there is one: it says exactly what each value is, while a PDF has to be read from where things are printed. Open **Sync → Add source → Import bank statements** and choose one account's files, several at once if the bank limits how long an export can be. Name the account, check the preview, then import. Files chosen together import all together or not at all, and dates that overlap are counted once.

The preview shows how Timeline read the columns, what is new, and the totals out and in. It asks when a file can be read two ways, such as `01/02/2026`, and warns when the running balance doesn't add up, when a period is missing between files, or when another account already has the same transactions. **Change columns** corrects a wrong guess. The columns are remembered, so the account's later files need no setup: select **Import** beside it in **Sync**.

- **Check the account and the totals before importing.** An import can't be removed. If only the columns were wrong, import a file with the same columns again with the right ones, and every transaction read from those columns is corrected in place.
- **PDF statements** are checked against the totals and balances they print about themselves, and the preview says so when anything disagrees or when there is nothing to check against. A PDF with several accounts, such as one for each savings account, shows a tab for each. Import each into its own account, one after another from the same PDF. The account then remembers which tab is its own, and the preview asks before another is imported into it. When several PDFs each have accounts with the same name, choose one PDF at a time. Scanned statements and ones with a password can't be read.
- **Card statements** keep the merchant's address, so you can search for it, and show payments and refunds as such when the file says which is which. Any other money in is a credit.
- **Duplicates** are found by the bank's transaction ID on the same day, or by date, amount, currency and description. When a file words its transactions differently from the ones the account has, as a PDF often does, the balance after each is used instead of the description. Two identical purchases on one day are both kept when one file holds both, or when their times or balances differ. If two files each hold one and nothing tells them apart, only one is kept. The preview says when a new transaction may be one you already have.
- **To rename an account**, open it in **Sync** and change **Account name**. Its transactions, old and new, show the new name.
- **Pending transactions** are left out until a later file shows them finished. Declined ones are never imported.
- **Files put in the account's folder** import without a preview, so one that needs a question answered, has rows that can't be read, doesn't add up or belongs to another account stays in the folder and shows as failed under **Activity**. So does a PDF whose own totals and balances don't show that it was read right, or with several tables when none has been chosen for the account or they share a name. Import it from **Sync** instead. An account added before PDFs were supported takes only CSVs from its folder until you add `*.pdf` to its file patterns under **Advanced**.

Don't import statements from an account that Timeline already syncs: each transaction would appear twice.

## Thriva Setup

Thriva uses password authentication to access blood test biomarker results.

1. Create credentials file `~/.config/timeline/thriva.json`:
   ```json
   { "email": "alice@example.com", "password": "your-password" }
   ```
2. Run `bun run src/platforms/thriva/parser.ts` to sync biomarker results
3. Token (JWT) is cached for ~24 hours, auto-refreshes on next sync

Account name is derived automatically from email (e.g., `alice@example.com` → `alice`).

Each biomarker result is stored as a separate event with:
- Title: `Vitamin D: 80 nmol/L ++` (with level indicators: `++` optimal, empty for normal, `!` abnormal, `!!` highly abnormal)
- Tags: biomarker ID, category (e.g., vitamins, lipids, liver), level

Orders are stored as `thriva:order` events with order total and date.

**MCP Tools** (live API queries, not stored data):
- `get_thriva_status` - Subscription status, next scheduled test date
- `get_thriva_orders` - Recent order history

## Gmail

1. In a signed-in HTTPS browser, open **Sync → Gmail → Settings → Google Cloud setup**. Copy the redirect URI.
2. Enable the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com) in Google Cloud. Set up the consent screen, add your account as a test user if needed and create a separate [Web application client](https://console.cloud.google.com/auth/clients) with that redirect URI.
3. Download the client JSON and select it in Timeline. Choose **Connect with Google**. The [read-only scope](https://developers.google.com/workspace/gmail/api/auth/scopes) covers your entire mailbox. Timeline cannot send mail or mark it as read.
4. Enable the source and save. To refresh right away, use **Sync now**. Open **Overview** to search recent subjects, participants and excerpts. Choose a day in Timeline to see that day’s threads. **Open in Gmail** uses the browser’s default Gmail account.

Each refresh checks up to 30 threads with sent mail in the last 30 UTC days. Gmail can return older messages in those threads. Timeline keeps only recent subjects, addresses, names, times and short excerpts, and requests no message bodies or attachments. It skips drafts, trash, spam and common automated mail such as list messages and auto-replies. These filters can miss automated mail. A thread needs at least one remaining sent message. Hiding a contact hides threads containing their exact linked email address. A name alone does not establish a match.

The preview and credentials live in local app state. They stay outside the main archive, global search, AI summaries, MCP and Timeline’s database backups. System backups may still copy them. A failed refresh keeps the previous preview. Older messages disappear from view when they age out and leave storage on the next successful refresh. **Disconnect and clear preview** stops syncing and removes the local preview and credentials. To revoke the grant at Google, also remove it from [your Google account](https://myaccount.google.com/connections).

Each chat needs its own approval and can follow the same thread independently. After [sharing search results with T3 Code](mcp.md#one-time-gmail-search), you can follow a Gmail thread. Timeline checks it about every five minutes, independently of the hourly preview. Only messages newer than the search results go to that chat, including replies you sent before choosing **Follow**. A reply that starts another Gmail thread stays out.

Updates include the sender, subject, UTC time and up to 8,000 characters of cleaned text per message. Timeline marks your own replies and partial text, removes recognizable quoted copies and excludes attachments, remote images, drafts, spam and trash. Some quoted text may remain. Each update starts an AI turn and may use credits.

Open [Following in T3 Code](#follow-a-conversation-in-t3-code) from **Sync → Gmail → Overview** to check deliveries or stop a follow. An update already in flight may still arrive. A hidden participant blocks delivery. Disconnecting Gmail pauses updates until you reconnect the same account. Follow settings, the subject and delivery IDs stay in local app state outside stripped backups. Timeline fetches new message text for delivery without saving it there.

## Google Health Setup

Google Health replaces the Fitbit Web API sync for current health metrics. Existing Fitbit history remains readable, and Fitbit Google Takeout imports still work. VO2 max is not available from Google Health.

1. Open **Sync → Google Health → Settings → Google Cloud setup** in your signed-in HTTPS browser. Copy the redirect URI shown there.
2. Enable the [Google Health API](https://console.cloud.google.com/apis/library/health.googleapis.com). In [Google Cloud](https://console.cloud.google.com/auth/clients), add the exact URI to your Web application client's authorized redirect URIs. If you only have a Desktop client, create a Web application client in the same project.
3. Select the downloaded web client JSON in Timeline if this is a new client. An existing web client in `~/.config/timeline/google-health.json` works without uploading it again. Choose **Connect with Google** or **Reconnect**, sign in and return to Sync. Enable automatic sync separately if needed.

**New permissions available** means the current connection can keep syncing. Choose **Reauthorize** to review the added permission with Google. Grant profile, sleep, activity and health metrics for normal sync. Location is optional. Cancelling or missing a required permission keeps the previous connection. Timeline stores an uploaded client with its tokens in the local OAuth record, excluded from app-state backups. Keep your client JSON for recovery. For older connections, Timeline checks the Google Health account ID before switching clients. If the old grant has been revoked, confirm only if you will use the same Google account. Choosing a different one would mix its history into the existing account.

With location access the next scheduled sync starts with recent GPS workouts and fills in up to ten missing routes per run, including workouts already in Timeline. To stop new downloads, remove access in your Google account and reconnect without location. Previously synced coordinates remain in `app-state.db` and its backups even if you later withdraw access.

Workout cards automatically draw saved route outlines in the browser. Select an outline to zoom in on the [day map](#day-map).

## comma.ai Setup

1. In [comma Connect](https://connect.comma.ai/), select your device and copy its 16-character dongle ID from the URL.
2. Open **Sync → Add source → comma.ai**. Enter the **Device ID** in Settings and save.
3. Sign in at [useradmin.comma.ai](https://useradmin.comma.ai/), choose **Get JWT** and copy the token into **Set comma.ai token**. This grants access to your comma account. Keep it private and replace it here when it expires after 90 days.
4. Enable automatic sync and save. Choose **Sync Now** to import immediately.

Enabling this source stores precise GPS routes and Connect identifiers in Timeline’s private app state and its backups. These stay separate from timeline events, MCP and exports. Timeline downloads coordinates only for the map. It does not retain signed URLs or download thumbnails, footage or logs.

Timeline checks the selected device every hour by default. Each sync looks back seven days for drives, including late uploads and corrections. A drive that crosses the cutoff keeps its original start time. Turning off sync or deleting a drive from comma.ai leaves imported drives and their GPS data in Timeline.

Each drive shows its start, end, elapsed time and distance in miles when available. Route outlines are drawn locally and can fill in over several syncs. Timeline labels an endpoint when it matches an unambiguous local place within about 100 metres. No coordinates go to a geocoding service. **Open in Connect** takes you to the drive on comma.ai.

## Day map

Open **Map** on a day to see its location pins, Google Health workouts and comma.ai drives together. Workouts are teal and drives are amber. Select a route outline on a card to focus on that journey, then choose **All day** to see the rest. Select a source above the map to hide or show its pins and journeys without changing the timeline. The map remembers these choices. If you previously hid a pin category, a source with any of those pins on that day starts off until you choose it. Events at the same coordinates share a pin. Opening a route from its card shows that source again. Sources hidden on the day timeline stay hidden on the map.

Payments that Monzo marks as online stay in the timeline. The map skips them because the coordinates can point to a merchant’s office or a placeholder location.

Cards draw outlines locally. Only opening the map requests street tiles from MapTiler. Tile requests reveal the area viewed, while the GPS tracks stay in your browser and Timeline.

## Jellyfin Setup

Install Playback Reporting on Jellyfin and create a dedicated dashboard API key. In sync settings, enable Jellyfin, enter the reachable server URL (including its base path), the Jellyfin server’s IANA time zone, and the IDs of the users to import, and save. Then choose **Set server token** and paste the key. The key has administrator privileges. Timeline sends it only to the server it was entered for: saving a URL on another scheme, host or port removes it. Timeline requests sessions only for the selected users. `JELLYFIN_TOKEN` in the env file still works and takes precedence (see [Secrets](macos-host.md#secrets)).

Optionally restrict imports to library IDs; sessions whose library cannot be established are then skipped. Changing the selection applies to future syncs and retains previously imported history. A play's duration is the plugin's played time. It leaves out only the pauses the client reported, so it can run longer than the time actually watched. Where Jellyfin reports the item's runtime, the duration is capped at it and the day view marks it "up to"; the plugin's figure stays in the raw session. The day view leaves out plays shorter than 30 seconds, and lists back-to-back plays of one item as one entry with each sitting under it. Missing library items retain their recorded session title. Offsetless local times that fall in a daylight-saving gap or repeated hour are preserved in the raw session with an unknown timeline timestamp.

Each sync saves a batch of thumbnails for movies and episodes in the selected users’ libraries, starting with recent plays. Timeline serves these from its media store. Plays without artwork still appear as text.

### Import a Jellyfin activity export

Set the permitted user IDs on the Jellyfin sync settings page. Enable `[inbox].watch_enabled`, then add an [inbox source](#inbox-sources) with the **Jellyfin activity log** parser, the folder `jellyfin` and, under **Advanced**, the pattern `*.jsonl`. Then drop a completed version 1 Jellyfin activity export into that directory using a fresh filename. Keep a separate private copy. The importer validates the entire export and commits it atomically. An unlisted account, conflicting log record, or invalid checksum rejects the whole file. The file importer uses the selected user IDs independently of API credentials and live-sync library filters. A unique same-item start and stop up to 12 hours apart give the play a duration from start to stop, including pauses, capped like a plugin session's; the uncapped estimate stays in the raw data. Identifiable devices must agree. Each plugin session takes precedence over the latest compatible start in the preceding 90 seconds. A lone start has unknown duration. Stop-only records remain available as raw evidence. Timeline retains the first available item snapshot when a later export overlaps. Set the live sync and export to the same server time zone. Move rejected files out of the inbox before correcting them, since the watcher retries them.

Before moving an export into the watched directory, try the preview first against a copy with the matching app-state database. Use the same importer revision for the preview and installed inbox handler. Use the existing Timeline database (with its sibling app-state database and configured Jellyfin users):

```sh
TIMELINE_DB_PATH=/path/to/timeline.db bun run src/platforms/jellyfin/scripts/preview-activity.ts /path/to/export.jsonl
```

The command validates the file and runs the importer in a transaction that it rolls back. It prints counts only. After an import, open Jellyfin on the Sync page and select **show metadata** on the import's history entry to see the same counts. Created counts distinguish estimated and unknown duration. Evidence-only stops have no paired start. Superseded rows count the matching start and any paired stop from this file. New, enriched and already-stored rows account for every accepted row. The report also separates updated viewings by estimated or unknown duration. Unchanged evidence counts only as already stored when reporting stop-only and superseded rows. Invalid input rejects the whole file.

Movie and episode classes become movie and episode events. An unresolved item keeps the generic activity type; an unsupported class rejects the file at its line number. A re-added item has a different Jellyfin ID, so its plays do not pair or deduplicate across that change. The original sentence and every provider ID are retained. If the description starts with the resolved title (optionally prefixed by the series and ` - `) followed by ` on `, the remainder is the device name. Otherwise only a single ` on ` identifies a device; an ambiguous split leaves the device unknown and the full sentence available. An unresolved viewing displays that sentence. Matching uses the account, Jellyfin item ID, timing and available device evidence.

## Trakt Setup

Trakt uses OAuth2 to sync watch history (movies and TV episodes).

1. Create an app at https://trakt.tv/oauth/applications
   - Redirect URI: `http://127.0.0.1:8742/callback`
2. Save credentials to `~/.config/timeline/trakt.json`:
   ```json
   { "client_id": "...", "client_secret": "..." }
   ```
   Alternatively, set `TRAKT_CLIENT_ID` and `TRAKT_CLIENT_SECRET` environment variables.
3. Run `bun run src/platforms/trakt/parser-api.ts auth` - opens browser for OAuth
4. Token auto-refreshes

**Data synced:**
- Movies and TV episodes watched
- Watch history with timestamps

## Swarm (Foursquare) Setup

Swarm uses OAuth2 to sync your Foursquare check-ins as location visits.

1. Create an app in the [Foursquare developer console](https://foursquare.com/developers/apps).
   - Redirect URI: `http://127.0.0.1:8742/callback`
2. Save credentials to `~/.config/timeline/swarm.json`:
   ```json
   { "client_id": "...", "client_secret": "..." }
   ```
3. Run `bun run src/platforms/swarm/parser.ts auth` and complete the OAuth prompt.

**Data synced:**
- Check-ins as `location:visit` events, including venue, coordinates, categories, and optional comments

## Spotify Setup

Spotify uses OAuth2 to sync recently played tracks via the Web API. This supplements manual data exports with live tracking.

1. Create an app at https://developer.spotify.com/dashboard
   - Add redirect URI: `http://127.0.0.1:8742/callback`
2. Create `~/.config/timeline/spotify.json`:
   ```json
   {
     "client_id": "your-client-id",
     "client_secret": "your-client-secret"
   }
   ```
   Note: `client_secret` is optional if using PKCE-only flow.
3. Run `bun run src/platforms/spotify/parser-api.ts auth` - opens browser for OAuth
4. Token auto-refreshes (1-hour access token, long-lived refresh token)

**Data synced:**
- Recently played tracks (up to 50 most recent)
- Track name, artist, album, playback context (playlist/album)

**Limitations (API vs Export):**
- API returns only 50 most recent tracks (no pagination further back)
- No podcasts or audiobooks (music tracks only)
- No playback duration (`ms_played`) or platform info
- No shuffle/skipped/offline status

**Sync strategy:**
Poll frequently (every 30-60 min) to capture plays before they roll off the 50-track limit. [Importing an export under the same account](#inbox-sources) adds older plays and updates matching API events with richer metadata.

**Account detection:**
Account name is auto-detected from your Spotify profile on first sync. No manual configuration needed.

## Spotify Playlist Tracking

Tracks the public follower count (the "saves"/likes number shown in the Spotify UI, i.e. `followers.total`) of specific playlists over time. Reuses the Spotify auth above — no extra credentials. Readings are stored as a daily time series in the `spotify_playlist_observations` table (not the `events` table, since a follower count is a gauge sampled over time rather than a discrete event).

1. Authenticate Spotify (see Spotify Setup above).
2. Before the first service startup, bootstrap the source in `config.toml`,
   listing playlists by ID, `spotify:` URI, or `open.spotify.com` URL. Playlist
   settings are not currently exposed by the generic Sync settings editor:

   ```toml
   [sync.spotify-playlists]
   interval = "12h"
   playlists = ["0123456789ABCDEFGHIJKL"]
   ```

3. (Optional) Backfill history from a manually-kept log. Spotify's API only exposes the *current* count, so historical data must be seeded:

   ```bash
   bun run src/platforms/spotify/scripts/seed-playlist-follows.ts \
     --playlist 0123456789ABCDEFGHIJKL \
     --csv <path-or-google-sheet-url> \
     [--name "Playlist Name"] [--date-col Date] [--count-col Likes] [--dry-run]
   ```

   The CSV needs a date column and a count column. A Google Sheets `/edit` URL is rewritten to a CSV export automatically. Seeded rows are marked `origin = 'seed'`; synced rows are `origin = 'api'`.

Query the series with SQL/MCP, e.g. `SELECT observed_date, follower_count FROM spotify_playlist_observations WHERE playlist_id = '...' ORDER BY observed_date`.

## Google Places Setup

Google Places resolves Place IDs (from Google Timeline exports) to human-readable names.

1. Enable the **Places API (New)** in [Google Cloud Console](https://console.cloud.google.com/apis/library/places.googleapis.com)
2. Create an API key at https://console.cloud.google.com/apis/credentials
3. Restrict the key to "Places API (New)" only
4. Set the `GOOGLE_PLACES_API_KEY` environment variable in `~/.config/timeline/env`

**Cost**: ~$0.017/request (Basic fields). Google provides $200/month free credit. Resolved places are cached in the `places` table — each Place ID is only fetched once.

**Data resolved**: Place name, formatted address, latitude/longitude.

**Standalone usage**:
```bash
bun run src/platforms/google/places/resolve.ts --dry-run     # Preview unresolved count
bun run src/platforms/google/places/resolve.ts --verbose      # Resolve all, showing each
bun run src/platforms/google/places/resolve.ts --limit 50     # Resolve first 50 only
```

## GitHub Setup

GitHub uses a Personal Access Token (PAT) to access activity via the API. This syncs issues, PRs, comments, and reviews.

1. Create a PAT at https://github.com/settings/tokens
   - Classic token with `repo` scope, or fine-grained with repository access
2. Save credentials to `~/.config/timeline/github.json`:
   ```json
   {
     "token": "ghp_...",
     "username": "your-username",
     "token_expires": "2025-12-31"
   }
   ```
3. Run `bun run src/platforms/github/parser-api.ts` to sync

**Data synced:**
- Issues you created
- Pull requests you created
- Issue comments
- PR reviews and review comments
- Commit comments

The `token_expires` field is optional but recommended for tracking PAT expiration.

Exports and API sync name pull requests differently: GitHub export files write `github:pull_request`, while API sync writes `github:pr`. Filter on both to see all of them.

## WakaTime Setup

WakaTime/Wakapi uses the standard config file at `~/.wakatime.cfg` to access coding activity.

1. Ensure your editor plugins are configured and sending heartbeats
2. For WakaTime.com: Get API key from https://wakatime.com/settings/api-key
3. For Wakapi (self-hosted): Get API key from your Wakapi settings
4. Your `~/.wakatime.cfg` should contain:
   ```ini
   [settings]
   api_url = https://api.wakatime.com/api/v1  # or your Wakapi URL
   api_key = waka_...
   ```
5. Run `bun run src/platforms/wakatime/parser-api.ts` to sync

**Data synced:**
- Coding sessions with project, language, and editor info
- Aggregated from heartbeats into meaningful sessions
- Deduplicates with file-based WakaTime export data

## Steam Setup

Steam uses a simple API key (no OAuth) to access gaming activity.

1. Get your API key from https://steamcommunity.com/dev/apikey
   - Requires a Steam account with a purchase (any game)
   - Domain name can be anything (e.g., `localhost`)
2. Find your Steam ID at https://steamid.io/ (the 17-digit `steamID64`)
3. Run `bun run src/platforms/steam/parser.ts auth` — enter API key and Steam ID when prompted
4. Run `bun run src/platforms/steam/parser.ts` to sync

**Data synced:**
- Game library with playtime (`steam:game:added`)
- Play sessions reconstructed from playtime deltas (`steam:session`)
- Achievement unlock timestamps (`steam:achievement`)

**Session reconstruction:**
Steam does not store session-level play history — only cumulative playtime totals. Sessions are reconstructed by polling every 15 minutes and tracking playtime deltas between syncs. The more frequently the sync runs, the more accurate session boundaries are.

**Achievement backfill:**
First-time sync gradually checks achievements across all games (up to 50 unchecked games per sync cycle). Recently played games are always checked first. Full backfill typically completes in 5-10 sync cycles.

**Rate limits:** The Steam Web API has a generous limit of 100,000 requests/day. A typical sync cycle uses 1 call for the game library plus 2 calls per recently played game (achievements + schema).

## Google Messages Setup

Live SMS, MMS and RCS text sync from the Google Messages app on your phone, using the same device-pairing protocol as Google Messages for Web (via Beeper's `libgm`). Events land under the `google-messages` source as `sms:*`, `mms:*` and `rcs:*` with `phone` identities, keyed per conversation the same way as the SMS Backup & Restore `phone` source. The backfill covers everything the phone still holds, which is the same retention the XML backups captured, so this source supersedes the XML import; until `phone` rows are removed or sources are unified per contact, the overlap period appears under both. MMS and RCS attachments (photos, GIFs, audio, files) are downloaded with their messages into media storage. Where the phone unlocks only the smaller copy Google stores beside the original, that copy is stored instead, and the attachment's `raw_data` keeps the original's dimensions next to a `thumbnail` status so the degraded ones stay identifiable. A part with no key for either copy is recorded as unrecoverable.

**Requirements**: the phone must be online (everything is proxied through it), and Google-account cookies are needed to pair — QR pairing no longer exists.

1. Install or update Timeline.app. It includes the matching sidecar; no Go installation or separate binary copy is needed for app users. For development or Linux, follow the [standalone build instructions](../../tools/timeline-gmessages/README.md#build).
2. Create `~/.local/share/timeline-gmessages`, save `cookies.txt` there using the [cookie extraction instructions](../../tools/timeline-gmessages/README.md#1-extract-account-cookies), then pair from that state directory:
   ```bash
   mkdir -p ~/.local/share/timeline-gmessages
   cd ~/.local/share/timeline-gmessages
   ~/Applications/Timeline.app/Contents/Resources/timeline-service/bin/timeline-gmessages pair
   ```
   Use `/Applications/Timeline.app/...` instead if you installed there. This writes `session.json`; the sync source only needs that file, not the cookies.
3. In the sync dashboard, enable **google-messages** and set **Account label** (stored as `source_account`, e.g. a phone nickname). Leave **Sidecar binary** on **Use default** to track app updates. The state directory remains `~/.local/share/timeline-gmessages`.

The packaged default is the sidecar beside the app's Bun runtime, resolved relative to the running bundle. Outside the app (`bun run dev`, `sync:once`, Linux), the explicit default remains `~/.local/share/timeline-gmessages/timeline-gmessages`; there is no fallback from a missing bundled binary. A configured binary override always wins, including an override pointing at the old default. Select **Use default** and save to remove that override. Defaults are not persisted as overrides, so existing installations with no override switch automatically. Updating the app leaves the old standalone executable and all pairing state untouched; the old executable is simply unused when the bundled default is selected.

Your own messages carry your phone number as their identity (`phone:+44…`, one per SIM), so link those identities to your contact like any other. The first run backfills everything the phone still holds (typically 30–40 minutes for several thousand messages); each conversation's cursor is saved as soon as it completes, so an interrupted run resumes where it stopped, and later runs only page conversations with new activity, listing every conversation once a day and only the most recently active ones otherwise. A conversation that fails to page (network drop) is reported and retried next run without losing the others' progress. If the session is revoked, the run fails with a re-pair instruction — delete `session.json` and pair again. App updates replace the sidecar together with the service; standalone installations must rebuild it when upgrading the source.

Attachments arrive with the messages that carry them, so a source that was synced before media import existed holds text only for that period. To backfill, clear the source's cursors and let the next run re-page every conversation (messages already indexed are skipped; their attachments are stored):
```bash
sqlite3 ~/.local/share/timeline/app-state.db "DELETE FROM sync_state WHERE source = 'google-messages'"
```

**Live updates** is off by default. Turn it on to keep one connection open through the existing pairing and store messages as the phone sends them, usually within a second or two. Timeline checks for missed messages hourly while the connection is live and every 30 minutes otherwise, including when live updates are off. A custom interval overrides both defaults.

After a gap, Timeline queues a catch-up as soon as the connection returns. If the phone stops responding, Timeline defers the sync after one phone timeout and keeps each completed conversation’s progress. The Sync page, service status and MCP freshness show when the wait began and when the last sync succeeded. [Sync alerts](macos-host.md#sync-alerts) cover extended waits. With live updates on, a response from the phone queues a catch-up. Regular checks and **Sync Now** still try the phone in either mode. A completed catch-up resets the timer for the next scheduled check.

The Sync page, service status and MCP freshness show the connection state and last push. Open **Google Messages → Overview → Run history** and expand a run’s metadata to see recent connection changes and what triggered a catch-up. If the phone rejects the pairing, the connection stays closed and the source shows **Re-auth required** until a sync succeeds after you pair again.

Use **Refresh** in a conversation header to fetch messages and reactions from its usual one-hour overlap. The button appears for conversations that resolve to a single phone thread on the configured, paired account, including archived threads. It waits behind a running sync. If the thread has never finished syncing, Refresh reads its available history.

Conversations show each message's reactions and who added them. A sidecar built before reactions named people still works: its reactions show without names, and a count of one per emoji, until it's rebuilt and the message is fetched again. Custom reactions from Google Messages show as an icon, because their images exist only on the phone. A sync notices a changed reaction only when it re-fetches the message, which each daily full listing does for messages up to 14 days older than the conversation's last sync. A reaction added to an older message, or to a conversation idle for longer than that, is missed, unless **Live updates** is on: then the phone sends the reacted message as the reaction lands, whatever its age. Clearing the cursors as above re-fetches everything, which also fills in reactors on rows imported from an older sidecar.

## WhatsApp Setup

Imports text messages from one-to-one chats and groups, plus connected one-to-one calls, from the encrypted backup WhatsApp writes on Android, `msgstore.db.crypt15`. A call needs a chat entry linked to a matching call log entry. The same disappearing-message rules apply to both texts and calls. Group and unanswered calls, statuses, Channels, broadcast lists, media and system messages are left out. Text replies omit the quoted message. People use the same `phone:+44…` identities as the other phone sources. Someone the phone knows only by their privacy id (LID) becomes `whatsapp:lid:<id>`, which you can link to a contact. One-to-one chats key on the number, the same way the `phone` source does; groups key on their group id. Group names come from the backup, but contact names don't: they come from the contacts Timeline already has. A one-to-one chat shows its contact's name, or the identity's display name or username, and otherwise its number; a hidden contact's chat keeps the number.

Direct and group chats show anonymous emoji counts on text messages. A new backup can add reactions to earlier messages. Timeline replaces the counts when the backup has a newer reaction change for that message. An empty reaction records a removal. A missing row alone can't reliably establish a removal, so counts can stay out of date until a newer change appears. Timeline skips expiring reactions and incoming group reactions whose sender it can't identify.

1. On the phone, open WhatsApp → **Settings → Chats → Chat backup → End-to-end encrypted backup**. It must be protected by the **64-digit encryption key**: a backup protected by a password or a passkey can't be decrypted outside WhatsApp. If it uses a password or passkey, turn end-to-end encrypted backup off, turn it on again and choose **Use 64-digit encryption key instead**. WhatsApp shows the key once and can't recover it, so save it in your password manager.
2. Type the key into `~/.config/timeline/env` on the Timeline host yourself, as `WHATSAPP_BACKUP_KEY=…`. Spaces between the groups of four are fine. Don't paste it into a chat, an issue or a file in a repository. Timeline reads it only to decrypt a backup in memory, and its errors name the variable, never the key. Restart the service after editing the file.
3. Add an [inbox source](#inbox-sources) with the **WhatsApp encrypted backup** parser. Set its account to your own phone number as `+` and the country code and digits, with no spaces, for example `+447700900000`. Timeline stores it as the messages' `source_account` and uses it as your own `phone:+447700900000` identity, so the messages you sent land under the same person as your calls and texts. A plain label such as `personal`, which other inbox sources accept, is refused, and so is a number without the `+`.
4. Send the backup with the [companion app](#companion-app), or copy it from the phone's `Android/media/com.whatsapp/WhatsApp/Databases/msgstore.db.crypt15` into that folder, by Taildrop, Quick Share or `adb pull`, renamed with the date: `msgstore-2026-12-01.db.crypt15`. The inbox skips a name it has already seen, so each copy needs a new one. Archiving also moves a file under its own name, so a copy left as `msgstore.db.crypt15` would replace the earlier copy of that name in the archive. The source takes only `.crypt15` files, so a decrypted database never lands in the inbox or archive.

A group without a subject is titled with up to three of its recent senders, in alphabetical order, and how many others there are, such as “Alice, Bob, Carol and 2 others”. Only people with imported messages count, so this may differ from the current membership. Previously imported groups need no new backup.

The backup is decrypted and opened in memory; the decrypted database is never written to disk, and the inbox and archive only ever hold the encrypted file. Each backup is a full snapshot. A new one can pick up calls from earlier backups if they are still in the chat and call log. A message is imported once, whether a backup names its chat by number or by LID. When a newer backup maps a LID to a number, earlier one-to-one messages with that person move to their number and its conversation, and their earlier group messages take the number as sender; importing an older backup again doesn't undo that. If you linked the LID to a contact, the number joins that contact when the messages move, unless it already belongs to another contact. A backup that can't be decrypted (no key, a wrong key, or a cut-off copy) fails with a reason on the Sync page and stays in the inbox.

When the backup supplies an edited message’s original ID, Timeline uses it to match the message across backups and WhatsApp for Mac. Backups never replace stored text. If both versions are already in Timeline, both stay.

WhatsApp doesn't document its database. The importer refuses a file missing required message or call columns, names what's missing and leaves the file in the inbox. Reaction tables are optional. If the reaction table is present but the required add-on or expiry columns are missing, the import skips reactions and reports `unsupportedReactionSchema`. Rows it didn't import are counted by reason (`notImported:type:image`, `notImported:type:unknown:<code>`, `notImported:chat:broadcast`, …) in the import's metadata. To show a backup's shape without any of its content (table and column names, row counts and `PRAGMA user_version`), run this from a checkout with `WHATSAPP_BACKUP_KEY` set:

```bash
bun run src/platforms/whatsapp/parser.ts --inspect ./msgstore-2026-12-01.db.crypt15
```

The same command imports a backup directly, `bun run src/platforms/whatsapp/parser.ts <file> <account>`, and accepts a plaintext `msgstore.db` too.

Timeline keeps every LID ↔ number pair a database has shown, in `whatsapp_lid_map`, because a later database can drop or contradict one. A LID resolves to a number only when that is its only number and the number's only LID. Otherwise, for example after someone changes number, the LID is disputed: messages already imported stay where they are, messages that need it are skipped and counted as `lid-disputed`, and the import reports how many LIDs are disputed. A dispute can't be settled yet. An inbox source's archive keeps the backups, so skipped messages can be imported once that is possible.

The backup importer skips chats with disappearing messages switched on and messages sent while the timer was on, even after it is switched off. Messages imported before the timer was switched on stay. Both are counted as `disappearing:chat` and `disappearing:message`.

### Optional WhatsApp for Mac sync

To see texts between backups, link WhatsApp for Mac to the same phone, leave it open on the Timeline host and enable **Sync → WhatsApp for Mac**. It's off by default. Timeline uses the number from your enabled WhatsApp encrypted backup inbox. If more than one number is configured, it waits for you to choose one by disabling the other inboxes. Keep sending nightly backups.

Timeline checks the desktop app's local database about once a minute. It reads one-to-one and group texts, including links. After WhatsApp reopens, Timeline picks up messages as the app catches up, even if they were sent days ago. When the database changes or a backup arrives, Timeline checks messages from the last seven days for reactions, edits and deletions. Only the Mac sync applies edits. If WhatsApp was closed, Timeline catches up on edits when you reopen it, provided the messages are still within that window. Timeline keeps earlier versions and marks messages deleted for everyone without erasing their text. Follows send new messages only. The nightly backup fills in calls, phone numbers, message times and reactions, including reactions to older messages.

**Disappearing messages.** The Mac database has no timer information. Timeline waits for a backup imported after this feature was installed and only reads texts into your timeline for chats that the last imported backup showed with the timer off. It also skips individual messages that any imported backup marked as disappearing, even after they expire from the phone. Sync reports how many messages are waiting for a backup to confirm a chat's settings. **A timer switched on since the last backup won't be detected until the next one.** Messages already imported stay in Timeline. Leave Mac sync off if you need the phone's disappearing-message checks on every text.

**Full Disk Access.** macOS [protects WhatsApp's files from other apps](https://developer.apple.com/documentation/xcode/accessing-app-group-containers). Timeline's service needs Full Disk Access to read them, because the lighter permission macOS offers lasts only until the service restarts, which every update does. Turn the source on, wait a minute, then open **System Settings → Privacy & Security → Full Disk Access** on the Mac and turn on **Timeline**. The next check picks it up. This lets the service read every file in your account and is much broader than WhatsApp alone. Until it's on, Sync says so and Timeline doesn't touch WhatsApp's files.

### Removing WhatsApp data

To undo WhatsApp imports, disable WhatsApp for Mac, stop the service and back up `timeline.db`. Then run this with Timeline's SQLite, for example from `bun repl` with `src/db/sqlite.ts`; the system `sqlite3` may lack the FTS5 module the delete triggers need. First list the numbers that only WhatsApp brought in, with no contact, to look over before removing them:

```sql
SELECT DISTINCT i.id, i.platform_id FROM identities i
JOIN event_people ep ON ep.person = 'phone:' || i.platform_id AND ep.source = 'whatsapp'
WHERE i.platform = 'phone' AND i.contact_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM event_people o WHERE o.person = ep.person AND o.source <> 'whatsapp');
```

Then delete the events, the LID identities and mappings, and the identities you chose from that list:

```sql
DELETE FROM events WHERE source = 'whatsapp';
DELETE FROM identities WHERE platform = 'whatsapp';
DELETE FROM whatsapp_lid_map;
DELETE FROM whatsapp_backup_state;
DELETE FROM identities WHERE id IN (<ids from the list>);
```

Deleting the events removes them from search, conversations and people counts through the database's triggers. If semantic search is set up, the text of those messages also stays in `embeddings.db` until removed there: the `event` documents whose `source_key` is a deleted event's id (list them with `SELECT id FROM events WHERE source = 'whatsapp'` before deleting), and the `conversation-window` documents whose `source_key` starts with `["whatsapp",`, each with its rows in `embedding_vectors`, `embedding_document_events`, `conversation_windows` and the model's `vec_model_<n>` or `vec_model_<n>_window` table, plus `conversation_window_pending` rows for those conversations. Search never shows a deleted event, so this only matters for what stays on disk.

In `app-state.db`, beside `timeline.db`, clear the Mac cursor with `DELETE FROM sync_state WHERE source = 'whatsapp-mac';`. For the inbox source, also delete its import records with `DELETE FROM processed_files WHERE source = '<source name>'`; otherwise the same backups are skipped by hash if dropped in again. Delete the archived backups from the source's archive folder as well, unless you mean to import them again.

## Pixel Recorder Setup

On Sync, add a Pixel Recorder inbox source and copy the original M4A exports into its folder. Keep the English date or weekday name (for example `12 Mar at 14_05.m4a` or `Tuesday at 09_42.m4a`). Manual inbox imports allow a single `Copy of ` prefix and either `_` or `-` between hours and minutes. Timeline uses the host time zone and accepts the creation timestamp or that timestamp minus the audio length only when exactly one matches the day and minute in the filename. If neither matches, Timeline also accepts the calculated start up to two seconds after that minute ends, provided the creation time falls outside that window. It keeps the calculated timestamp. Custom names, ambiguous times and files without an embedded Google transcript fail import. The original audio stays in the media store. Select a transcript timestamp on the day card to play from there.

For the [Android companion](#companion-app), name this local source `pixel-recorder` and follow [Upload from a tailnet device](#upload-from-a-tailnet-device) with `--source pixel-recorder`. Include the other sources you still use on the same token. No account is needed for Pixel Recorder.

Tap **Pick Pixel Recorder folder** and allow read access to **Internal storage → Recordings**. The companion ignores filenames starting with `Copy of ` during preview, manual upload and automatic sync. Review the local preview, then choose **Include existing** or **New only**. New only skips every filename in the preview snapshot, even an unfinished file or a later replacement with the same name. Pick the folder again to change that choice. Tap **Upload Pixel recordings** to send eligible files. The app checks only direct children, waits for files to settle for two minutes and looks for the embedded Google transcript track. Keep the default lowercase `.m4a` extension and English name. Files over 100 MiB stay on the phone. Timeline validates the transcript and time on import. Upload never removes the originals or requests transcription.

Turn on **Sync Pixel recordings automatically** to check about every 15 minutes on unmetered networks when the battery is not low, including after reboot. Offline failures retry with backoff. A refused token pauses Pixel sync until you fix it and tap **Upload Pixel recordings**. If access is lost, pick the folder again. Picking a folder resets automatic sync so you can review the new choice first.

If the embedded Google track contains no words, you can still play the original audio. If an earlier import failed with `empty Google transcript` and the file is still in the inbox, run the inbox sync again. No new upload is needed.

For speaker labels or a first transcript, set an ElevenLabs key in Settings. Choose **Transcribe** if there's no transcript or **Regenerate** to make another version. Review the estimated credits and confirm to send audio and any terms you enter to Scribe. The first transcript appears on the card and in search. You can compare later versions, choose which one to use, name Scribe speakers locally and switch back to a saved version without paying again.

## Call recordings Setup

Imports calls recorded on Android with Cube ACR. Each recording is one `call-recordings` event, with no transcript until you ask for one; its audio is stored in Timeline's media store, so it is backed up to R2 and evicted like other media.

Cube's Google Drive backup puts the `.amr` files in a Drive folder. Add an rclone inbox source for that folder with `parser = "cube-acr"` (example in [`deploy/macos/config.toml.example`](../../deploy/macos/config.toml.example)) and enable **inbox-rclone** on the Sync page; a `type = "local"` source you copy files into works too.

Timeline reads everything else from the file name, `<app>_YYYYMMDD-HHMMSS_<contact>.amr`, for example `phone_20260315-181753_07700900123.amr`. `<app>` is `phone`, `whatsapp`, `gmeet` or `facebook`; the time is the phone's local time, read in the Timeline host's time zone. The `_<contact>` part may be missing, and may itself contain underscores and spaces. The length comes from the AMR frames. A file whose name doesn't have that shape, or that isn't a whole AMR file, is reported as an error on every run and left in the inbox; nothing is guessed. A file whose audio is already imported, under any name, is skipped; different audio under a name already imported is reported and left in the inbox.

Browsers can't play AMR, so on macOS each recording is also converted to AAC (`.m4a`) with the built-in `afconvert`. Play the call directly on the day timeline or in a conversation. Select **Open recording** to go straight to that call in **Recordings**, where you can read or request a transcript and change the linked contact. The call sets the time and duration. If the recording starts later, the player shows when it starts and how much audio is available. A recording with no visible call on that day keeps its own card. The AMR original is kept as well. Where conversion fails, and on Linux, which has no `afconvert`, the recording is still imported and its card says why it can't be played.

Waveforms load automatically as call recordings come into view on the timeline, in a conversation or when you expand a call in **Recordings**. Click the waveform to seek, or select a marker to jump to keypad tones or likely ringing. These are estimates based on sound. A marker can be wrong, and Timeline never skips audio automatically. Keypad markers group nearby tones without identifying the keys.

In **Recordings**, the transcript follows playback and highlights the current turn even when you scrub while paused. Scroll through the transcript to read at your own pace. Seek in the player or select a transcript timestamp to resume following. Timestamps show elapsed time. The clock beside the player shows the local time in the recording's time zone. Hover over a timestamp to see that turn's local time.

Waveforms need Homebrew’s `ffmpeg` on the Mac running Timeline and a local AMR original up to two hours long. Timeline analyses the audio in memory the first time you view it, without restoring it from backup or sending it to a transcription service. It saves the waveform, never the decoded audio, in `app-state.db`, so later views load at once and still work after the local original moves to backup storage. An update that improves the analysis makes each waveform again on its next view, which needs the local original. If a waveform is unavailable, the player and transcript still work.

`app-state.db` backups include saved waveforms, usually under 10 KB per recording. Deleting a recording's event by hand leaves its waveform there, where Timeline no longer shows it. To clear them all, run `DELETE FROM recording_waveforms` in `app-state.db`; each is made again on its next view if its AMR original is still on the Mac.

Who a call was with comes from Timeline, never from the recorder. When a phone or WhatsApp recording's contact text is a phone number (dialling characters only, at least seven digits; Cube writes an international number's `+` as `_`, as in `phone_20260311-115151__447700900123.amr`), normalised as the call log's numbers are, the recording uses the same `phone:+44…` identity as the call log and messages. Without a number, a recording can take its caller from a single matching Timeline call. Contact text stays in raw data as a hint.

Without a number or a unique matching call, phone recordings import as **Unknown caller**, even if the filename contains a name. Older pending files qualify on the next normal scan. A single later overlap links the call without changing the stored title or people. Multiple overlaps leave it unlinked. If any overlapping call involves a hidden contact, the numberless phone recording and its transcript stay out of default views and searches. Direct access by recording ID still works.

WhatsApp recordings match only [WhatsApp calls](#whatsapp-setup), and those calls match only WhatsApp recordings. The call must cover at least 75% of the recording, with the two starts or the two ends within 20 seconds. This allows Cube to start late or stop early. A recording without a number waits for one such call with a resolved phone number and a single WhatsApp account in Timeline. The recording keeps its own time and duration.

Meet and Facebook recordings without a number wait for one overlapping call. Each run of the recording source's inbox job retries waiting files and counts them as `filesWaiting`. That job runs when a new recording arrives, when a phone or WhatsApp backup makes calls available for matching and, for an rclone source, after every inbox-rclone pull.

The inbox-rclone pull for a `cube-acr` source uses `rclone copy` rather than `sync`, so a waiting file stays in the inbox if Cube removes it from Drive. With `archive_path` set, an imported file is moved to the archive and deleted from the Drive folder, as for every rclone inbox source; without it, imported files stay in the inbox and are skipped by hash.

A `type = "local"` `cube-acr` source can also take recordings uploaded with a token (see [Upload from a tailnet device](#upload-from-a-tailnet-device)). Re-sending a file that is still waiting is accepted without rewriting it, and different audio under the name of a waiting or archived file is refused as `filename_in_use`, so a waiting recording is never replaced. Each accepted upload queues a sweep of the source, which retries files still waiting, as does any new file the watcher sees; a local source has no periodic rclone sweep. A form upload's 5 MiB limit holds about 54 minutes of narrowband AMR at its highest bitrate, less for wideband. A longer recording goes as a streamed `PUT` of up to 100 MiB, about 18 hours, which is how the [companion app](#companion-app) sends one.

### Transcribing a recording

In **Recordings**, each untranscribed call offers **Transcribe**, with an estimate in ElevenLabs credits, once an ElevenLabs API key is set under **Settings → Transcription**. Create the key at [elevenlabs.io/app/developers/api-keys](https://elevenlabs.io/app/developers/api-keys) (the link is beside the field). ElevenLabs offers no way to preselect a key's permissions, so for a restricted key tick Speech to Text access, to transcribe, and User read access, to read the credits left; without User read, Settings says so and Transcribe is refused, because the service checks the credits before sending. The key is kept like source credentials, write-only, and `ELEVENLABS_API_KEY` in the environment file takes its place. Pressing it shows the estimate and the credits left on your ElevenLabs plan; confirming sends the recording to ElevenLabs Scribe (`api.elevenlabs.io` only) with only the terms shown. For a first transcription, Timeline suggests names from your contacts. You can edit or clear the terms before confirming. The estimate includes the 20% surcharge only when you send terms. The service checks the estimate again and sends nothing when it has changed, when it is more than the plan has left, when the recording is under 10 seconds or silent, or when the recording already has text.

Open **More → Recordings** to browse calls and Pixel Recorder audio, search names and transcripts, or filter by source and transcript status. Search ignores case for A–Z. For other letters, match the original capitalization. Expand a recording to play it, link contacts or work with the transcript. For a matched caller, **Change** corrects just that recording. **Unlink** removes the correction and restores the original match. For an unknown caller, choose **Link to contact**.

In **Recordings → Vocabulary lists**, save names and short phrases for recurring conversations. In the transcription confirmation, **Vocabulary lists → Add terms** copies a list into this recording, skipping duplicates. You can edit the copy without changing the list. Lists live in Timeline's app-state database and its backups. Only the final terms go with the audio to Scribe.

For a first transcription, **Terms sent to Scribe** also includes up to eight short spellings you corrected on earlier calls with the same contact. Timeline identifies them below the field. Remove any you don't want to send before confirming. Both calls must match one visible contact by phone. Timeline skips calls with a manually assigned caller, hidden participants or an unclear match.

Timeline checks the last 50 corrections on each of up to 20 recent eligible calls, skipping versions with more than 65,536 characters of edit history. Only corrections still present on the chosen version count. Timeline excludes spellings that match a hidden contact's full display name. Undoing a correction or switching versions changes future suggestions.

**Regenerate** fills in the terms saved with the current transcript version. Editing or hiding a vocabulary list doesn't change terms already copied to a visible recording. If you sent no terms, the field stays empty. Retrying a failed transcription uses the terms from that attempt. To go back to the current version's terms after a new version fails, choose **Dismiss** before **Regenerate**.

Optional **Suggest for** associates a list with a contact. When you open **Vocabulary lists** on another recording linked to that person, matching lists appear first. A single matched caller also qualifies. A manual correction takes priority. A withheld number alone never suggests a list. Remove the association by editing the list and choosing **Remove contact**. Hiding the contact hides their lists. Deleting the contact keeps the lists and removes the association. The association stays in Timeline and never assigns a speaker.

The transcript appears under the player, one line per change of speaker, with a numbered speaker and time, and with the model and date it was made with. It is stored as the event's text, so full-text search, the MCP tools and, where [semantic search](embeddings.md) is set up, its embeddings endpoint get it, but it is left out of day summaries and journal questions. Converting the audio needs macOS's `afconvert`, so on Linux the card says transcription needs the macOS service.

For calls, **Speaker limit → Auto** lets Scribe decide how many voices it hears. Timeline keeps even brief speakers, which can help with automated menus and transfers. You can choose a limit from 1 to 32 before transcribing or regenerating. The limit does not guarantee that Scribe will separate every voice. Existing and queued versions keep their original settings.

Only a limit of **2**, including calls transcribed with the previous default, applies the following cleanup. A speaker beyond the two who say most, with at most 10 words and at most 2% of the call's, is folded into the speaker talking before them (after them at the very start). Nothing is folded when the second speaker says as little, since either could be the real one, and a speaker you have named is never folded. Someone who really was on the call but said only a word or two is folded the same way, and a folded speaker can't be named. The card shows this as soon as the transcript is read. Where the event's stored text, which search reads, still has the stray speaker's own line, it changes the next time you name, rename or clear the speakers.

The card then asks who Speaker 1 is, showing their first few lines: **Me** (offered once your own contact has a name), the person Timeline knows on the call, or **Someone else…** with a name you type. On a two-speaker call, the card can suggest the remaining name. Each choice names only that speaker. Choose **Voicemail** or **Automated system** for a recorded greeting or phone menu, or leave a speaker unnamed. When Scribe heard only one voice, the card says so. **Rename speakers** changes the names later, and **Clear names** goes back to the numbered speakers. Names are kept with the transcript, apart from what Scribe returned, and the event's text is rewritten with them, so full-text search and the MCP tools attribute each line to a person. Semantic search picks up a rename only after a full index run, as for any [changed content](embeddings.md#background-indexing). Naming sends nothing to ElevenLabs and costs no credits. It changes no contacts or identities, and a name that isn't a contact stays on that one call. It is refused if the names changed in another window meanwhile, or if the event's text no longer matches the transcript, and the text is then left as it is.

When one label covers both a phone menu and a person, select the speaker above the first line you want to correct. In **Change speaker**, leave **Through** at **This turn only** or choose the last line to include. Only turns with that speaker change. Choose an existing speaker, **Automated system** or **New speaker…** and save. To undo a correction, select the corrected label and choose **Restore original speaker**. **Clear names** keeps the turn assignments. Corrections stay with this version and appear in **Compare**. If the version or speaker assignments change while you’re editing, reopen the editor before saving.

In **Recordings**, select a word or phrase in one turn of a call and choose **Correct**. You can also choose **Correct transcript** below the transcript and type what to find. Matches are case-sensitive. Enter the replacement, check the timestamped previews and select the occurrences you want to change. **Undo correction** reverses the most recent batch of word changes on this version, even after you reopen the recording. Speaker assignments and turn times stay in place.

Copied text and full-text search use the corrected words. **Compare** also uses them, though it ignores changes in capitalization and most punctuation. Timeline keeps the original Scribe response and applies your changes only to this version. While it has corrections, the turn boundaries stay fixed even if you clear speaker names. Editing and undoing send nothing to ElevenLabs and cost no credits.

The confirmation also offers to **Level the volume** first. Call recordings are mono, and one side is often much quieter than the other; levelling lifts the quieter side frame by frame with ffmpeg's `dynaudnorm` filter, which can let Scribe hear words it missed, but it also lifts background noise, so it is a choice rather than the default. It needs Homebrew's ffmpeg on the Timeline host (`brew install ffmpeg`); without it the option is greyed out and says so. Only the copy sent to ElevenLabs is levelled, never the stored recording, and a levelled transcript is labelled "levelled" beside its model and date. The run records the filter settings it was made with.

The confirmation also picks the Scribe model: Scribe v3, the default, or Scribe v2, the model before it, which ElevenLabs charges the same for. A transcript made with a model that is no longer the default, or levelled with settings that have changed since, says so beside its model and date (for example "Scribe v3 is available"), as a reason to make a new version; nothing is transcribed again unless you ask.

**Regenerate…** under a transcript asks ElevenLabs for a new version of it, with the same estimate and confirmation as the first. The new version is made beside the current transcript, which stays on the card, in search and in the MCP tools while it is being made, and if it fails; a failed one says why until you dismiss it. Once it is ready, the card says how many more or fewer words it has. **Compare** shows the stretches where the two differ most, side by side, with the words only one of them has marked and a play button for each stretch, so you can listen to what was said. **Use new version** makes it the recording's transcript and rewrites the event's text as naming does; **Keep current** leaves the transcript as it was. Neither sends anything or costs credits. The version replaced is kept, and **Compare with previous** switches back. One version is in play at a time: while one is being made or waits to be compared, neither Regenerate nor Compare with previous is offered. Regenerate is also not offered once the event's text no longer matches the current transcript, since no version could then be chosen. If the words match but the voices differ on a call, Compare shows the first difference in speaker labels. Speaker names belong to the version they were given on. When the current version has names and neither version has speaker reassignments or word corrections, **Compare** suggests them for the other version's speakers, each taking the name of whoever was talking at the same time, and offers to keep those names. This is unchecked by default when the speaker limit or number of detected speakers changes on a call. A speaker no name clearly matches, for example one heard only in stretches the current version missed, stays numbered, and the card asks who they are. Choosing is refused if the transcript changed in another window meanwhile, or if the event's text no longer matches the current transcript.

A recording is never sent twice by accident. While one request is in flight, further presses are refused. A request that failed before ElevenLabs transcribed anything can be tried again. One that stopped while sending, for example because the service restarted, may have been charged, so the card says so and asks for a second confirmation before paying again.

## MacBook screen recall

Periodic Apple Vision OCR'd screen captures imported as `screen:capture` events. See [recall-setup.md](recall-setup.md).

## Claude category exports

In **Sync → Sources**, choose **Import** beside the Claude inbox. Check the
destination account, then drop the JSON from the export email or choose it
with **Choose files**. Links expire within 24 hours and may work only once.

- **Download and import** sends the listed conversation, project and memory
  links to the Mac hosting Timeline. Sign in to Claude in its default browser
  first. Keep Sync open while the Mac opens each link in turn. Timeline asks
  macOS to keep the browser in the background. It looks
  for new matching ZIPs in Downloads and leaves them there. Avoid downloading
  another export at the same time. **Stop** cancels collection, though a
  download already open in the browser may finish.
- **Import ZIPs** works with files you already have, including after a stopped
  download. Use **Download parts manually** for missing parts, then select all
  listed ZIPs from the same export. With manual selection the links stay in
  this browser.

If you already have the ZIPs, you can skip the JSON and choose them together
from the initial picker. Include all conversation, project and memory parts
from one export. Without the JSON, Timeline cannot tell if the last part is
missing. You can also upload a single ZIP.

For multiple parts, Timeline keeps the ZIPs together and checks the batch
before importing. For exports over 128 MiB, use the folder command below.

**Download settings → Run test on Mac** checks whether the Mac service can recognise one
sample ZIP saved by its default browser. Allow Downloads access if prompted.
A save prompt, automatic extraction or a different download folder can prevent
detection. You can delete the test file afterwards.

Supply the same account name used for previous imports; the export's account UUID
is retained as metadata, not used as the database account key. Inbox sources pass
`account` from their source configuration to the parser.

```sh
TIMELINE_DB_PATH=/path/to/timeline.db bun run src/platforms/claude/parser.ts /path/to/export-folder account-name --dry-run
TIMELINE_DB_PATH=/path/to/timeline.db bun run src/platforms/claude/parser.ts /path/to/export-folder account-name
```

The input may also be a single ZIP. Category parts are processed in filename order;
a manifest is optional, but listed files must be present when one is supplied.
The CLI never fetches download links. Browser download suffixes are accepted; unknown
ZIPs, duplicate parts and gaps are rejected. Unsupported memory and project ZIPs stay unprocessed in the inbox until a
version supporting them is installed. Other unsupported categories are explicitly
skipped. Legacy combined exports
remain supported. A complete validation pass precedes any writes. Dry runs open
the database read-only. The CLI uses `TIMELINE_DB_PATH` when supplied, otherwise
resolves the service database from its environment file and configuration. It
refuses to create a missing database, prints the absolute path and event count,
and loads the same SQLite library configured for the service. If Claude history exists
under another account, and the export overlaps that account or the supplied
account has no history, real imports require `--allow-new-account` to confirm
that this is a separate account.

Messages retain the identity `conversation UUID:message UUID` within the supplied
account. New branch messages are added alongside their parents. Conversation
non-empty renames update display titles while retaining the original raw export; existing
message content and raw data change only with `--refresh-raw-data`, which archives
the previous raw data in `event_versions` before replacing it. Raw blocks are
stored twice only when normalization changes their representation; redundant text
is omitted when it equals the normalized event content. Empty messages are
skipped and empty conversations counted separately. Previews report renames and
messages already stored under other accounts.

Memory category ZIPs import each file by its account-relative path and each project
memory by project UUID. The legacy conversation memory keeps `memory:0`, matching
the previous importer. Memory edits update the existing event and archive its prior
raw data in `event_versions`; unchanged imports add no versions. File timestamps
come from `updated_at`. Undated project and conversation memories have a null
timestamp on first import; the existing legacy memory keeps its original date.
Empty memory content is skipped and counted, never used to blank an existing record.

Project ZIPs import project descriptions, instructions and full documents as
`claude:project` events, identified by project UUID within the account. Edits archive
prior raw data before updating the record. Project and memory records share
`project:<UUID>` tags. Timeline links a conversation when its structured memory
paths point to exactly one known project in that account. It recognises both older path segments and
Claude’s newer memory document paths in assistant tool results. The
`project-link:inferred-memory-path` tag distinguishes these from declared links.
Mac chat workspaces can use the newer paths in already imported chats immediately.
The next Claude import reconciles the stored tags.
No project field is declared by the conversation export. Plain text mentions are
ignored. Import order does not matter: project imports reconcile links from
stored messages and memories, without changing their raw data or unrelated tags.
Previews count links and tag changes for already-stored conversations and memories;
they exclude records the import has yet to create. Ambiguous and absent matches
remain unlinked.
