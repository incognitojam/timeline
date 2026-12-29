# AGENTS.md

This file provides guidance to AI coding assistants when working with code in this repository.

## Project Overview

Timeline is a personal data aggregator that indexes exports from various services (Spotify, Google, Reddit, LinkedIn, etc.) into a unified searchable SQLite database. The goal is to create a queryable timeline of personal history, similar to Ploze but self-hosted with full control over the schema.

## Shipping requested changes

For this repository, a request to implement a routine, reversible change is my explicit request to open and merge its pull request and verify delivery. Respect narrower requests such as investigation, a mockup, local work only, or a PR for my review. This permission covers only the requested change.

- For an open-ended design change, show me a preview using synthetic data and wait for my approval before opening the PR. A clear “I like it” is enough to ship that design. If the design changes materially, show me again for approval.
- Use judgment about extra review. Pause for my decision if the change involves a material risk I haven't accepted, such as losing data, exposing private information, interrupting recordings, or changing signing or release policy. Explain the specific risk and your recommendation.
- Follow the [Git Guidelines](#git-guidelines) and [Test Guidelines](#test-guidelines). Run the `review-branch` skill for the required independent review, address feedback, and use auto-merge when the only remaining blockers are required checks. Watch the PR through merge, fixing failures within scope. Never bypass branch protections.
- Confirm the merge commit on `main` and monitor Trusted CI. For Mac runtime changes, follow the automatic [service payload](docs/operations/releases.md#service-payloads) or [app update](docs/operations/releases.md#edge-builds) through installation. Verify that [the live service](#service-deployment) is healthy and its `version.commitFull` is the merge commit or a descendant. For native changes also verify the running app build.
- Report the PR and what you verified. If delivery stalls, distinguish merged, published and live. Ask before a manual deployment, revert or follow-up fix on `main`.

## Vendored Repositories

This project vendors external repositories under `repos/`.

  - Use vendored repositories as read-only reference material when working with related libraries
  - Prefer examples and patterns from the vendored source code over generated guesses or web search results
  - Do not edit files under `repos/` unless explicitly asked
  - Do not import from `repos/` - application code should continue importing from normal package dependencies

When writing Effect code, inspect `repos/effect/` (pinned to the installed Effect release; provenance and refresh instructions in [repos/README.md](repos/README.md)). Start with `LLMS.md` and `ai-docs/src/` for examples, and `packages/effect/src/` and `packages/effect/test/` for implementation and tests. Check import paths and APIs against `node_modules/effect/package.json`, `node_modules/effect/src/`, and the shipped `node_modules/effect/ai-docs/` before using examples from another branch or version. In particular, effect-smol's main-branch examples use `effect/unstable/*` paths and older CLI constructors; the installed package uses `effect/cli` with constructors such as `Flag.String` and `Argument.String`.

When reasoning about SolidJS reactivity (signals, resources, Suspense/transitions) or Solid Query behavior, read the actual implementation rather than guessing: `repos/solid/` (pinned to the installed solid-js version; the reactive core, including createResource and SuspenseContext, is `packages/solid/src/reactive/signal.ts`) and `repos/query/` (pinned to the installed @tanstack/solid-query version; the Solid adapter is `packages/solid-query/`, cache/observer logic in `packages/query-core/`).

## Service Deployment

**Never install a local build of Timeline in the live macOS account, even temporarily for testing.** This includes running `build.sh --install`, copying a local bundle into Applications, patching or re-signing the installed app, and switching the live service to a local payload. Changing the signing identity can interrupt recordings and invalidate macOS permissions. A local build number ahead of the release feed can block Sparkle updates. For a requested reinstall, use the [signed, notarized CI release](docs/operations/macos-distribution.md#installing) for the Mac's configured update channel.

Timeline self-hosts on a **macOS** host. The menu bar app runs recall capture in-process and owns the service and Tailscale LaunchAgents; the service runs under launchd from the packaged runtime inside `~/Applications/Timeline.app` — see [docs/user/macos-host.md](docs/user/macos-host.md).

**Architecture**:
```
Service (main process: app-bundled Bun runtime)
  ├── Main Thread
  │   ├── API Server (Hono, serves built web app, reads from timeline.db)
  │   └── App State DB (read/write: chats, messages, sync_log, etc.)
  │
  └── Worker Thread (keeps API responsive during syncs)
      ├── Sync Scheduler (per-source settings from app-state.db, writes to timeline.db)
      └── Inbox Watcher (fs.watch for new files, processes imports)
```

**Key Design**: Sync and import operations run in a separate Worker thread so they don't block the API event loop. The worker is the only thread writing to `timeline.db`, while the API only reads from it and reads/writes to `app-state.db`.

**Paths (macOS host)**:
- Bootstrap config: `~/.config/timeline/config.toml` · Secrets: `~/.config/timeline/env`
- Database: `~/.local/share/timeline/{timeline.db,app-state.db}` · Media: `~/.local/share/timeline/media`
- Logs: `~/Library/Logs/timeline/service.log`
- Runtime: `~/Applications/Timeline.app/Contents/Resources/timeline-service`
- The installed service never reads or mutates the checkout.

**Service commands (macOS)**:
```bash
launchctl print gui/$(id -u)/dev.incognitojam.timeline-service        # status
tail -f ~/Library/Logs/timeline/service.log                           # logs
launchctl kickstart -k gui/$(id -u)/dev.incognitojam.timeline-service # restart
curl -s http://127.0.0.1:3001/api/health                              # API is localhost-only
```

> **Stopping the service (backfills/maintenance)**: `touch ~/.local/share/timeline/service.hold` *before* `launchctl bootout` — Timeline.app self-heals a bare bootout within ~30s. Remove the hold to restore (see [docs/user/macos-host.md](docs/user/macos-host.md), "Stopping the service for maintenance").

**Authentication**: `AUTH_PASSWORD` is required outside development/test. Protects `/status`, `/status.md`, and all `/api/*` routes except `/api/health` and `/api/auth/*`; MCP endpoints use their own token auth ([MCP server](#mcp-server)). Uses Basic Auth (`curl -u ':password' URL`). Cookie set automatically on success. For local development authentication, see [Running locally](docs/operations/development.md#running-locally).

**Status page**: `/status` shows service health, sync stats, and scheduler state. Use `/status.md` (or `Accept: text/markdown` header) for markdown output suitable for LLMs/agents.

**Performance**: The API emits [`Server-Timing`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Server-Timing) headers on responses (via Hono's `timing()` middleware). View per-request timing breakdowns in browser DevTools under Network > Timing. See `src/api/index.ts` for instrumented paths.

## Development Workflow

Test changes locally without waiting for CI. Use `bun run dev` for the service and web app. For the native app, run `(cd tools/timeline-app && ./build.sh && ./smoke.sh)` to build and test the bundle in the checkout. If a test needs to launch or install a local build, use a [separate macOS test account](docs/operations/macos-distribution.md#native-updates).

**Worktree/clone setup**: `bun run setup` (`scripts/setup.sh`) installs the pinned toolchain with mise (see [Toolchain](docs/operations/development.md#toolchain)), installs root + `web/` dependencies, links `./imports`, and runs `bun run seed` when `./timeline.db` doesn't exist yet. Agent harnesses run it on worktree creation; re-run it by hand any time.

**Synthetic database (the default)**:
```bash
bun run seed                       # Rebuild ./timeline.db, ./app-state.db and ./media/ from scratch
bun run seed -- --anchor=2026-01-31  # Pin the last day of history (default: today)
bun run seed -- --only=discord,spotify --out=.scratch/seed-x  # Iterate on one generator
```

`src/seed/` generates three years of activity for Alex Rivera, a fictional person, by writing a synthetic export for every source and running it through that source's real importer. Event content is deterministic for a given `--anchor` (import times and sync history follow the clock), contains no personal data, and is safe to screenshot in pull requests. Re-running `bun run seed` is the reset: use it to discard schema experiments or a broken local DB, then restart `bun run dev`, which keeps the replaced database open. Seeded attachments live in `./media/`; start the app with `TIMELINE_MEDIA_PATH=./media bun run dev` to serve them. When adding a source, add a generator in its platform's `seed.ts` (see `src/seed/context.ts`).

**Owner's real data (opt-in)** — `prepare-sample`/`prepare-full` copy the Timeline host's database (no SSH). Existing caches can be copied to another machine and reused there without the host DB.

```bash
bun run prepare-sample             # Reuse cached sample (any age) or generate; copy to ./timeline.db
bun run prepare-sample -- --refresh  # Force regenerate the sample
bun run prepare-sample -- --percent=2  # Sample 2% instead of default 1%
bun run prepare-sample -- --no-contacts  # Omit contact/identity tables
```

The script samples the local host DB (`[database].path` from `~/.config/timeline/config.toml`, default `~/.local/share/timeline/timeline.db`) into `~/.local/share/timeline/sample.db` and copies that to `./timeline.db`. The cache is reused regardless of age and does not require the host DB to remain available — pass `--refresh` (or `--percent`) on the Timeline host to regenerate it.

```bash
bun run prepare-full              # Reuse cached full DB (any age) or clone; copy to ./timeline.db
bun run prepare-full -- --refresh # Force re-clone from the host DB
bun run prepare-full -- --no-copy # Update the cache only (skip ./timeline.db)
```

`--full` clones the local host DB using a copy-on-write clone where the filesystem supports it (`cp -c` on macOS or a reflink on Linux). The clone is cached at `~/.local/share/timeline/full.db` (a distinct filename from the host's `timeline.db`, so the cache can never alias the live DB) and reused regardless of age or whether the host DB remains available; pass `--refresh` on the Timeline host to re-clone. It's a **dev snapshot, not a backup**: the clone omits the host's WAL, so it can lag the live DB by the most recent few MB of committed writes (immaterial for development; checkpoint the host first if you need the exact latest).

## Database Locations

- **Host (production)**: `~/.local/share/timeline/timeline.db` on the macOS host (`[database].path` from config)
- **Local development**: `./timeline.db` (repo-local, the default)

Set `TIMELINE_DB_PATH` env var to override.

### Local Development Database

For local development, `./timeline.db` is the default and doesn't require setting `TIMELINE_DB_PATH`. Agent worktrees run `bun run setup` on creation, so `./timeline.db` already exists. For standalone development, run `bun run setup` (or just `bun run seed`) first.

**Which database to use:**
- **`bun run seed`** — Synthetic data covering every source. Use it for UI work, API changes, parser and migration experiments, browser testing, and anything that ends up in a screenshot or pull request.
- **`bun run prepare-sample`** — A 1% sample of the host's real data, for reproducing something the synthetic data doesn't show. Never screenshot it.
- **`bun run prepare-full`** — A complete copy of the host database. **Recommended before testing backfill scripts, migrations, or features that need real volume.** Cheap on filesystems with copy-on-write cloning. Always test with `prepare-full` before running scripts against the host DB.

The `.no-local-db` marker file (in the repo root) prevents accidental writes when no local DB has been prepared. `seed`, `prepare-sample`, and `prepare-full` all remove it.

### App State Database

`app-state.db` lives alongside `timeline.db`. Stores chats, messages, day_summaries, and sync_log. Schema in `src/db/app-state.ts`.

## Commands

```bash
bun install

# Parsers: bun run src/platforms/<platform>/parser.ts [args...]
# Args vary by parser; check the CLI block near bottom of each file. Setup: docs/user/source-setup.md

# Run the web app (uses the harness's workspace ports when available, otherwise free ports)
bun run dev
bun run dev -- --background   # detached; returns once the web app answers
bun run dev:status            # ports/URLs of this worktree's dev server
bun run dev:stop              # stop it; never pkill -f (it matches your own shell)
# Details: docs/operations/development.md#background-runs-status-and-stopping

# Point the frontend at the production API instead (skips the local API;
# useful for frontend-only changes that need realistic data). Use the host's
# full Tailscale name: the service refuses host names it doesn't answer on.
API_HOST=https://timeline.example.ts.net bun run dev

# Run MCP server (for testing)
bun run mcp

# Embeddings / vector search (experimental — needs sqlite-vec + an embeddings
# endpoint; see docs/user/embeddings.md for required env vars)
bun run embeddings index --limit 100
bun run embeddings search --limit 10 "query text"

# Run as persistent service (with scheduler, watcher)
bun run service

# Lint
bun run lint                          # Run Biome linter (also runs in test.sh)

# Record release impact for a pull request; use --empty when none
bun changeset

# Focused examples (see Test Guidelines for when to run the full suite)
bun test --timeout 30000 src/shared/health-periods.test.ts src/shared/health-series.test.ts
(cd web && bun run test:run src/lib/conversation.test.ts src/lib/conversation-range-selection.test.ts)
./test.sh browser app.spec.ts --grep 'renders the app' --workers=1

# Query the database directly
sqlite3 ./timeline.db "SELECT * FROM events WHERE source='spotify' LIMIT 5;"

# Full-text search
sqlite3 ./timeline.db "SELECT * FROM events WHERE id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH 'search term');"
```

> **Syncs**: The scheduler in `bun run service` runs syncs automatically; the web UI's `/status` page can trigger any source on demand. To test one source in-process against scratch data, use `bun run sync:once <source>` ([Running one sync source](docs/operations/development.md#running-one-sync-source)) rather than booting the service.

> **Note**: Commands use `./timeline.db` by default. Override with `TIMELINE_DB_PATH=<path>`. Utility scripts live in `src/scripts/`, or in `src/platforms/<p>/scripts/` when they belong to one platform (backfills, verification, etc.).

## Recall Tooling

Mac screen recall runs inside `tools/timeline-app`, which also owns the service and Tailscale LaunchAgents. See [Development Workflow](#development-workflow) for local testing. The **Record Screen** menu toggle requests permission for Timeline and controls `~/.local/share/timeline/recall.pause`. Quitting the app stops capture; enable **Launch at Login** to resume after signing in. See `docs/user/recall-setup.md` for setup and migration from the retired Recall LaunchAgent.

`tools/timeline-recall` retains a standalone diagnostic capture tool sharing the app's capture engine. It is not required for normal recording. Its `create-signing-identity.sh` also supplies the stable identity used by local app builds.

## Architecture

### Database Schema (`src/db/schema.ts`)
Single unified `events` table stores all data from all sources:
- **Source tracking**: `source`, `source_id`, `source_account` (for multiple accounts per service)
- **Event data**: `type`, `timestamp`, `end_timestamp`, `duration_ms`
- **Content**: `title`, `content` (both indexed in FTS5)
- **Location**: `latitude`, `longitude`, `location_name`
- **Entities**: `people` (JSON), `tags` (JSON)
- **Raw preservation**: `raw_data` (original JSON, never modified for reprocessing)

FTS5 virtual table `events_fts` provides full-text search with automatic sync triggers.

### Platform modules (`src/platforms/`)

Everything about a platform lives in its module. A platform owns one or more source ids, and `google` keeps one folder per product. Sources and jobs that belong to the app itself are in `src/shared/system-sources.ts` and `src/sync/sources/`. Helpers shared by parsers are in `src/ingest/`.

- `src/platforms/<p>/meta.ts` and `shared/` are web-safe, and the web app imports them through `@platforms/*`. Everything else in the module is server-only.
- `src/platforms/<p>/index.ts` exports the platform's `PlatformModule` (`src/platforms/registry.ts`).
- `web/src/platforms/<p>/` holds its icon and web components. Solid can't resolve from `src/`, so web code can't live there.
- `src/platforms/boundaries.test.ts` enforces the import rules.

**Adding a platform:**
1. Declare its sources, colour, event types and traits in `meta.ts`, and list it in `PLATFORM_METAS` (`src/platforms/metas.ts`).
2. Write `parser.ts`, plus `sync.ts` if it syncs and `seed.ts` for its synthetic data (see `src/seed/context.ts`). In `index.ts`, export a `PlatformModule` with `syncSources` and a `loadSeeds` that imports the seed dynamically, so the service never evaluates it. List that module in `PLATFORMS` (`src/platforms/index.ts`), in the same order as `PLATFORM_METAS`.
3. Add its icon in `web/src/platforms/<p>/index.ts` and list it in `PLATFORM_DISPLAYS` (`web/src/platforms/index.ts`).
4. Run `bun run docs:sources`.

The source, icon, identity platform, renderer, sync and seed registries derive from these lists. Each source's `traits` decide which other lists it belongs to, such as conversation groups, session gaps, noisy sources and the embedding corpus. `CODING_AGENT_SOURCES` is written into trigger SQL in `src/db/schema.ts`, so reordering `PLATFORM_METAS` or changing that trait rebuilds those triggers on every database at next startup.

`bun run seed` fails if an importer writes an event type its source doesn't declare, or sets `conversation_id` on an event that isn't a message, since conversation reads use an index of messages only. `bun run check-event-types [db-path]` checks a real database the same way. Declare types no importer writes any more as `legacyEventTypes`.

**Parsers** read export files and insert into the unified schema:
- Parsers preserve original data in `raw_data` JSON field
- Use `source_account` to distinguish multiple accounts from same source
- `import_batch` groups related imports for easy re-import
- Unique constraint `(source, source_id, source_account)` prevents duplicates

### Data Flow
1. Raw exports stored in `~/.local/share/timeline/imports/{source}/` (preferred) or `./imports/{source}/` (gitignored, for quick local dev)
2. Parser reads export format, normalizes to events schema
3. Events inserted into `timeline.db` with FTS indexing
4. Query via SQL or future MCP server

### LLM Context Export (`src/export/`)
Exports events as readable text for LLM context windows. CLI (`cli.ts`) supports `contact`, `range`, and `conversation` commands. Smart group filtering for large chats (5+ people) uses asymmetric context windows.

### AI Features

Day summarization and journal prompts run text generation through configured LLM providers (`src/llm/`), resolving a model reference to a Vercel AI SDK `LanguageModel`. Providers are set under `[llm.providers.<name>]` in config: `openrouter` (needs `OPENROUTER_API_KEY`) or `openai-compatible` (any OpenAI-compatible server — LM Studio local or over the network, llama.cpp, vLLM). There is no baked-in default — with no `[llm.providers.*]` configured, text generation is unavailable. The first configured provider's models are addressed by bare id (e.g. `google/gemini-3.1-flash-lite`); others by `<provider>/<model-id>`. Model context windows (which size how much of a day is sent before chunking) are auto-detected per model — OpenRouter from its live API, LM Studio from its native `/api/v0/models` using the *loaded* window (embedding models excluded); `context_length` in config is a fallback for servers that don't report it. Summaries cached in `day_summaries` (keyed by date + model). The aggregated catalogue is served at `GET /api/summary/models` and selectable via UI dropdowns, grouped by provider.

### Sync Orchestrator (`src/sync/`)

Automated data syncing from API-based sources. Structure: `config.ts`, `types.ts`, `log.ts`, and `sources/` directory with one file per sync source.

**Configuration**: Per-source sync settings live in the `sync_sources` table in `app-state.db` and are edited from the web UI. Legacy `[sync.<source>]` sections in `config.toml` are imported once at `bun run service` startup when the table is empty, then ignored with a warning until removed. Discord account is auto-detected.

**Adding a sync source**: Export a `SyncSource` object with `name`, `description`, `enabled`, `canSync()`, and `sync()` methods from its platform's `sync.ts` and list it in that platform's `index.ts`. For an app-level job, add it to `src/sync/sources/` and register it in `src/sync/sources/index.ts`. A source with editable settings declares them through `configSchema`. Test it with `runSourceOnce()` from `src/sync/once.ts` rather than hand-assembling `SyncOptions`.

### Service Mode (`src/service.ts`)

Run as a unified service: `bun run service` (or `TIMELINE_CONFIG=/path/to/config.toml bun run service`).

**Configuration** (`~/.config/timeline/config.toml`): Bootstrap TOML with `[server]`, `[database]`, `[scheduler]`, `[media]`, `[backup.r2]`, `[llm]`, and `[inbox]` sections. Sync-source and inbox-source settings live in `app-state.db` after the one-time `[sync.*]` and `[inbox.sources.*]` imports (`src/inbox/sources-store.ts`). `config.toml` is read once at startup; restart the service to apply bootstrap changes.

### MCP Server

Timeline exposes an MCP server for AI assistants to query the timeline.

- **Stdio**: `bun run mcp` — for Claude Code, local MCP clients. Configure in `.mcp.json`.
- **HTTP**: `/mcp` endpoint (Streamable HTTP transport), with an MCP token in an `Authorization: Bearer` header; tokens, the older `MCP_TOKENS` and the legacy `/mcp/<token>` form are in [docs/user/mcp.md](docs/user/mcp.md#remote-http). Reachable from the tailnet via the menu bar app's Remote Access ([docs/user/macos-host.md](docs/user/macos-host.md#remote-access-tailnet-only)).

**Files**: `src/mcp.ts` (stdio entry), `src/mcp-tools.ts` (shared tools), `src/api/mcp-http.ts` (HTTP handler), `src/api/mcp-tokens.ts` (token validation).

## Key Design Decisions

- **Raw data preservation**: Always keep original export data in `raw_data` field so data can be reprocessed if schema/parsing improves
- **Nullable timestamps**: Some events (Reddit votes) have no timestamp - schema allows null
- **Multiple accounts**: `source_account` field tracks which account data came from
- **JSON for flexibility**: `people`, `tags`, `raw_data` use JSON for schema flexibility

## Linting

Biome enforces lint rules across `src/` and `web/src/`. Runs automatically in `test.sh`.

```bash
bun run lint                          # Run Biome linter
```

**Rules:**
- **No non-null assertions** (`!`) — fix the types or logic so `!` isn't needed. Allowed in test files (`*.test.ts`).
  - **Make types accurate**: If a type says `string | undefined` but the value is always present, fix the type (e.g., discriminated unions, narrower interfaces).
  - **Fail fast for internal data**: If a value should never be null, throw an error rather than silently falling back (`if (!x) throw new Error(...)` not `x ?? default`).
  - **Validate at boundaries**: Parse/validate user input and API responses at the boundary, then use accurate types internally.
  - **SolidJS `<Show>`**: Use the callback form `<Show when={value()}>{(val) => ...}</Show>` to get a narrowed accessor.
  - **Map has/set/get**: Capture the array in a variable instead of `.get()?.push()` after `.has()/.set()`.
- **No explicit `any`** (warning) — use specific types or `unknown` where possible

## Bash Guidelines

### IMPORTANT: Avoid commands that cause output buffering issues
- DO NOT pipe output through `head`, `tail`, `less`, or `more` when monitoring or checking command output
- DO NOT use `| head -n X` or `| tail -n X` to truncate output - these cause buffering problems
- Instead, let commands complete fully, or use `--max-lines` flags if the command supports them
- For log monitoring, prefer reading files directly rather than piping through filters

### When checking command output:
- Run commands directly without pipes when possible
- If you need to limit output, use command-specific flags (e.g., `git log -n 10` instead of `git log | head -10`)
- Avoid chained pipes that can cause output to buffer indefinitely

## Git Guidelines

### Release notes

Before opening or updating a pull request, follow [docs/operations/releases.md](docs/operations/releases.md). Every pull request must commit either a release changeset from `bun changeset` for a user- or operator-visible change, or an empty changeset from `bun changeset --empty` when the change should not appear in the changelog.

Treat the changeset as release metadata, not as a feature. Pull-request summaries and changeset text should describe the actual observable change.

- **Scoped commits**: Format as `<scope>: <description>` with an optional body/trailers. Scope is the subsystem touched (e.g., `api:`, `web:`, `sync:`); prefer deriving it from existing repo history.
- **Short titles**: Under 50 chars preferred, 72 max
- **Atomic and self-justifying**: Each commit (and PR) is one logical change, exercised at merge — not scaffolding nothing calls yet. If a feature has multiple moving parts, commit them together rather than splitting into non-functional pieces.
- **No dead code**: Nothing without a caller. Wire it up as it lands, or feature-flag it. When "keep it small" conflicts with "no dead code," no-dead-code wins — resolve with vertical slicing or a flag.
- **Slice vertically**: Build a thin end-to-end path first, then widen — not horizontally ("all backend, then all frontend"). Split frontend/backend only along a real seam (e.g. a versioned API contract) where each side is independently testable.
- **Separate mechanical from behavioral changes**: Renames, formatting, and moves go in distinct commits from behavioral changes (and ideally separate branches) to avoid introducing regressions.
- **Stack small dependent PRs**: Order them so each rung is consumed as it lands. If a PR is one rung in a stack, state what it depends on and what consumes it.
- **Commit why-rule**: Describe *what* changed. Add a reason only when you can cite a specific checkable artifact — a failing test, error/stack trace, API limit, measured behavior, or the GitHub issue for this slice. The artifact must explain why *this* change in *this* form, not just name the broader task. Put the reason in the body/trailer. Reference the GitHub issue there with `Closes #N` only when the commit resolves it, otherwise `Refs #N` / `Part of #N`. No artifact → no invented rationale; describe plainly or let a self-evident diff speak for itself.
- **Single source of truth**: Define each constant, config value, or type once — others import or derive it. Don't restate in comments/docs what the code, types, or schema already express; state each fact once, closest to where it's enforced.
- **Branch naming**: Name branches after the logical change, not the layer. Prefer `add-rate-limit-to-login` over `backend-changes`.
- **Clean up before opening a PR**: Rebase/squash the branch. Follow the [test guidelines](#test-guidelines) before pushing.
- **Link the issue in the PR body**: `Closes #N` if the PR resolves it, `Refs #N` / `Part of #N` if partial. No closing keyword unless it genuinely closes the issue.

### Pull request content

Treat everything in a pull request as public: descriptions, screenshots, recordings, and CI logs.

- **Synthetic data only**: Screenshots, recordings, and examples in a pull request must show synthetic data, never a personal database. Use the `bun run seed` database or the e2e fixtures in `web/e2e/`.
- **Attach images, don't commit them**: Upload screenshots with `gh pr edit <number> --attach './shot.png#Alt text'` (or `gh pr create --attach`). Never push images to a branch to embed them in a pull request.

### Code Review Checklist

Also apply the project-specific checks in `.agents/checks/` (parser/importer safety, database cleanup safety, PR atomicity, private identifiers).

- Flag code added without a caller, or an interface whose usage isn't in the diff.
- Flag mechanical changes (renames, formatting) mixed into behavioral diffs.
- Check the PR is atomic and self-justifying; call out scaffolding that adds no usable feature yet.
- Apply the commit why-rule: flag a stated why that cites no checkable artifact, and flag a closing keyword on a change that only partially addresses the referenced issue.
- Check commit/PR titles follow Scoped Commits (`<scope>: <description>`) with a scope already in use in the repo's history.
- Single source of truth for values: flag the same constant, config value, or type defined in more than one place.
- Single source of truth for docs: flag comments or docs that restate what the code/types/schema already express.
- When a PR adds or bumps a dependency, or uses a library API you're not certain is current, check the library's docs/changelog for breaking changes.
- Flag code comments, commit messages, or descriptions that contradict each other or the implementation.

## Fail Fast - No Silent Defaults

**NEVER create defaults that mask failures.** If a required config, environment var or dependency is missing, RAISE AN EXCEPTION AT INIT. Do not silently substitute a "safe" fallback that makes code appear to work while actually being broken. Swallowing errors to avoid exceptions is not defensive programming - it's sabotage. Your collaborators will waste hours debugging phantom failures that surface far from the root cause. A loud crash at startup is infinitely preferable to silent corruption downstream. If the system cannot operate correctly, it must refuse to operate at all.

## Test Guidelines

On an unshared machine, `./test.sh` must pass before committing, pushing or opening a PR. **When agents share a machine**, run focused checks for the change instead (see [Commands](#commands)) and leave broad regression coverage to CI. For runtime changes, exercise the changed behavior and adjacent flows and check for runtime errors. Required CI checks must still pass.

One `./test.sh` runs five jobs in parallel, and on Linux its backend job uses up to eight processes. Across all worktrees on the machine, designate one agent at a time to run heavy checks and wait for any existing heavy run to finish before starting another. If output goes quiet, keep waiting on the same execution handle.

The required `macOS app bundle` PR job runs automatically for native app, packaging, workflow and toolchain changes. Its exact path policy lives in [scripts/ci/native_check.py](scripts/ci/native_check.py). Add the `native-check` label to force it for any other PR when Darwin-specific behavior needs validation. See [native CI checks](docs/operations/development.md#native-ci-checks) for coverage on `main`.

- **No real personal data in tests** - Use generic names ("Alice", "Bob"), `example.com` emails, and placeholder locations
- **New API endpoints need smoke tests** - Basic coverage ensuring the endpoint responds correctly
- **Tests must run fast** - Slow tests get skipped; keep the feedback loop tight
- **Prefer seed data + integration tests over endless unit tests** - Test real behavior through the actual code paths
- **Seed file-backed databases with `seed()`** (`src/testing/seed.ts`) - row-by-row autocommits each wait for an fsync
- **Wait on events, not wall-clock deadlines** - await the promise, exit, or state change; the test timeout bounds a hang
- **Pass `--timeout 30000` to direct `bun test` runs** - `./test.sh` does; Bun (1.3 and 1.4) ignores a bunfig.toml timeout and applies a preload's `setDefaultTimeout` only to the first file, so a bare run uses the 5 s default and fails subprocess-heavy tests on a loaded machine
- **A timeout under load is not a test failure** - when `./test.sh` times out while other agents are using the machine, rerun the failing file alone; if it passes, say so in your report and let the pull request's CI be the full run. Don't raise a timeout to get past it. The exception is a backend test that ran [in memory](docs/operations/development.md#testing), which a busy disk can't slow down: investigate it. A direct `bun test` run needs `TMPDIR=/dev/shm` for that.
- **Leave paths to the preload** - `test/setup.ts` points HOME, TMPDIR, config, databases, media, and inbox at one per-run directory it removes afterwards; restore any override instead of deleting it

**Backend tests** use Bun's native test runner (`bun test`). Test files live alongside source in `src/**/*.test.ts`.

**Frontend tests** use Vitest with jsdom and `@solidjs/testing-library`. Test files live in `web/src/**/*.test.{ts,tsx}`. Run with `bun run test` from the `web/` directory.

## Frontend Stack Pitfalls

The web app uses SolidJS, TanStack Solid Query, and Tailwind v4. Key gotchas:

- **No emoji UI chrome** - Use components from `web/src/ui/icons.ts` for interface icons; emoji from user or source data, including reactions, remains unchanged.

### SolidJS (not React!)
- **Never destructure props** - breaks reactivity: use `props.name` not `const { name } = props`
- **Never destructure query results** - use `query.data` not `const { data } = query`
- **Signals are functions** - call them: `count()` not `count`
- **Prefer derived state over effects** - `const doubled = () => count() * 2` not `createEffect(() => setDoubled(count() * 2))`
- **Use control flow components** - `<Show>`, `<For>`, `<Switch>` instead of ternaries/map
- Use `splitProps()` and `mergeProps()` for prop handling

### Solid Query
- **Options must be a function**: `createQuery(() => ({ queryKey, queryFn }))`
- Signals work inside the options function: `queryKey: ['todos', filter()]`

### Vitest + SolidJS Testing
- See `.agents/skills/vitest-solid/SKILL.md` for testing patterns (render takes a function, no rerender, etc.)

### Tailwind v4
- Scale shifted: `shadow-sm` → `shadow-xs`, `rounded` → `rounded-sm`
- No more `bg-opacity-*` - use `bg-black/50` modifier syntax
- Config is CSS-first (`@theme` directive), not `tailwind.config.js`

See `.agents/skills/` for detailed patterns and examples.

## Current Data Sources

Generated from each platform's `meta.ts` by `bun run docs:sources`; a test fails when it's out of date. A trailing `*` stands for a suffix taken from the source's data.

<!-- sources:start -->
| Platform | Source | Event types |
|----------|--------|-------------|
| amex | `amex` | `transaction`, `transaction:entertainment`, `transaction:food`, `transaction:groceries`, `transaction:health`, `transaction:payment`, `transaction:refund`, `transaction:shopping`, `transaction:transport` |
| amp | `amp` | `amp:message:user`, `amp:message:assistant` |
| bank | `bank` | `transaction`, `transaction:bills`, `transaction:cash`, `transaction:credit`, `transaction:entertainment`, `transaction:food`, `transaction:groceries`, `transaction:health`, `transaction:payment`, `transaction:refund`, `transaction:shopping`, `transaction:transport` |
| call-recordings | `call-recordings` | `recording:unknown` |
| chatgpt | `chatgpt` | `chatgpt:message:user`, `chatgpt:message:assistant` |
| claude | `claude` | `claude:message:user`, `claude:message:assistant`, `claude:memory`, `claude:project` |
| claude-code | `claude-code` | `claude-code:message:user`, `claude-code:message:assistant` |
| codex | `codex` | `codex:message:user`, `codex:message:assistant` |
| comma | `comma` | `drive` |
| conductor | `conductor` | `conductor:message:user`, `conductor:message:assistant` |
| discord | `discord` | `message:dm`, `message:dm:attachment`, `message:dm:call`, `message:dm:forward`, `message:dm:poll`, `message:dm:sticker`, `message:group`, `message:group:attachment`, `message:group:call`, `message:group:forward`, `message:group:poll`, `message:group:sticker`, `message:guild`, `message:guild:attachment`, `message:guild:call`, `message:guild:forward`, `message:guild:poll`, `message:guild:sticker` |
| facebook | `facebook` | `message`, `message:audio`, `message:call`, `message:gif`, `message:photo`, `message:poll`, `message:share`, `message:sticker`, `message:unsent`, `message:video`, `post`, `post:page`, `comment`, `reaction:*`, `group:post`, `group:comment`, `group:join`, `event:invitation`, `event:response`, `friend:added`, `friend:removed`, `poke` |
| github | `github` | `github:commit_comment`, `github:create`, `github:delete`, `github:follow`, `github:fork`, `github:gist`, `github:issue`, `github:issue_comment`, `github:member`, `github:pr`, `github:pr_comment`, `github:pr_review`, `github:public`, `github:pull_request`, `github:release`, `github:star`, `github:wiki` |
| google | `google-calendar` | `event`, `event:all-day` |
| google | `google-keep` | `note:text`, `note:list` |
| google | `google-chat` | `message` |
| google | `google-fit` | `activity:*` |
| google | `google-search` | `search` |
| google | `google-playstore` | `app:install` |
| google | `chrome` | `browse` |
| google | `youtube` | `youtube:watch`, `youtube:search`, `youtube:like`, `youtube:subscribe`, `youtube:subscription`, `youtube:view` |
| google | `google-location` | `location:visit`, `location:transit` |
| google | `fitbit` | `sleep`, `sleep:nap`, `daily:breathing`, `daily:hrv`, `daily:readiness`, `daily:spo2`, `daily:stress` |
| google | `google-health` | `sleep`, `sleep:nap`, `exercise`, `daily:activity`, `daily:azm`, `daily:breathing`, `daily:heart`, `daily:hrv`, `daily:spo2`, `daily:temperature`, `daily:weight` |
| google-messages | `google-messages` | `sms:sent`, `sms:received`, `mms:sent`, `mms:received`, `rcs:sent`, `rcs:received` |
| instagram | `instagram` | `message:dm`, `message:dm:attachment`, `message:dm:audio`, `message:dm:share`, `message:dm:share:reel`, `message:dm:sticker`, `message:dm:unsent`, `message:group`, `message:group:attachment`, `message:group:audio`, `message:group:share`, `message:group:share:reel`, `message:group:sticker`, `message:group:unsent` |
| jellyfin | `jellyfin` | `jellyfin:movie`, `jellyfin:episode`, `jellyfin:activity` |
| linkedin | `linkedin` | `message`, `connection`, `job`, `education` |
| minecraft | `minecraft` | `minecraft:chat`, `minecraft:join`, `minecraft:leave`, `minecraft:advancement`, `minecraft:death` |
| monzo | `monzo` | `transaction`, `transaction:bills`, `transaction:cash`, `transaction:credit`, `transaction:declined`, `transaction:entertainment`, `transaction:food`, `transaction:groceries`, `transaction:shopping`, `transaction:topup`, `transaction:transport` |
| opencode | `opencode` | `opencode:message:user`, `opencode:message:assistant` |
| phone | `phone` | `call:incoming`, `call:outgoing`, `call:missed`, `call:voicemail`, `call:rejected`, `call:blocked`, `call:type*`, `sms:received`, `sms:sent`, `sms:draft`, `sms:outbox`, `sms:failed`, `sms:queued`, `sms:type*`, `mms:received`, `mms:sent`, `mms:draft`, `mms:outbox`, `mms:type*` |
| pixel-recorder | `pixel-recorder` | `recording:pixel` |
| recall | `recall` | `screen:capture` |
| reddit | `reddit` | `post`, `comment`, `message`, `vote:up`, `vote:down`, `save` |
| skype | `skype` | `message:dm`, `message:dm:attachment`, `message:group`, `message:group:attachment`, `message:call`, `call:log` |
| spotify | `spotify` | `listen:track`, `listen:podcast`, `listen:audiobook`, `listen:unknown` |
| spotify | `spotify-friends` | `listen:track:friend` |
| steam | `steam` | `steam:achievement`, `steam:game:added`, `steam:session` |
| swarm | `swarm` | `location:visit` |
| t3code | `t3code` | `t3code:message:user`, `t3code:message:assistant` |
| thriva | `thriva` | `thriva:biomarker`, `thriva:order` |
| trakt | `trakt` | `trakt:movie`, `trakt:episode` |
| wakatime | `wakatime` | `code:session`, `code:heartbeat` |
| whatsapp | `whatsapp` | `message:dm`, `message:group`, `message:dm:call` |
| (built in) | `journal` | `journal:qa`, `journal:reflection` |
| (built in) | `manual` | `note`, `transport:train`, `transport:flight`, `transport:bus`, `transport:taxi`, `transport:car`, `transport:tube`, `transport:ferry`, `transport:tram` |
<!-- sources:end -->

## Source Setup

See `docs/user/source-setup.md` for credentials and setup instructions for API-based sources (Monzo, Thriva, Google Health, Spotify, Trakt, GitHub, WakaTime).

## API Integration Best Practices

When implementing API-based parsers/sync sources:

### Rate Limiting
1. **Check response headers** for rate limit info. Two common patterns:
   - **Quota tracking**: `X-RateLimit-Remaining` tells you calls left (no delay needed between requests)
   - **Throttling**: `Retry-After` tells you to slow down (must wait between requests)
2. **Read the API docs** to understand which pattern applies
3. **On 429 errors**: Check for reset/retry header, stop sync and resume later
4. **Never guess** at intervals - always use the headers

### Incremental Sync
1. Store the latest synced timestamp/ID
2. Sync recent data first (most useful)
3. Backfill historical data gradually if quota allows
4. Exit cleanly when quota low - scheduler will resume

### Error Handling
1. Distinguish between retryable (429, 503) and permanent (401, 404) errors
2. Log rate limit state for debugging
3. Fail gracefully - partial sync is better than no sync
