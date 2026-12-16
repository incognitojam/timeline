import type { LocalWorkGate } from "../../jobs/local-work";
import { getSecret, getSecretStatus } from "../../config/secrets";
import { getAppStateDb, getSyncState } from "../../db/app-state";
import { openReadonlyTimelineDb } from "../../db/readonly";
import { getDb } from "../../db/schema";
import type { Database } from "../../db/sqlite";
import { getSyncSourceRow, parseSyncSourceSettings } from "../../sync/config";
import { backfillCutoff, BackfillError, checkBotAccess, executeBackfill, plan, snowflake } from "./reaction-backfill";
import { BOT_SECRET, type BackfillCommand, type BackfillResponse, type BackfillRun } from "./shared/backfill";
import { parseGuildConfigs } from "./sync";

function botStatus() {
  const { source: bot, updatedAt } = getSecretStatus(BOT_SECRET.name);
  return { bot, botRevision: updatedAt ?? bot };
}

function selection(app: Database, guild: string) {
  const source = getSyncSourceRow("discord", app);
  const account = getSyncState<{ userId: string }>(app, "discord-api")?.userId;
  const config = source?.enabled && parseGuildConfigs(parseSyncSourceSettings(source))[guild];
  if (!config || config.sync === "off" || !account || !snowflake.safeParse(account).success) {
    throw new BackfillError("Choose an enabled server after a successful Discord sync.");
  }
  return { account, config, ...botStatus() };
}

function availableChannels(db: Database, guild: string, { account, config }: ReturnType<typeof selection>) {
  return db.query<{ id: string }, [string, string]>(`
    SELECT cs.conversation_id id
    FROM conversation_summaries cs JOIN events e ON e.id = cs.latest_title_event_id
    WHERE cs.source = 'discord' AND cs.source_account = ? AND e.type GLOB 'message:guild*'
      AND json_valid(e.raw_data) AND e.raw_data ->> '$._channel.guild_id' = ?
  `).all(account, guild).map(row => row.id).filter(id => snowflake.safeParse(id).success &&
    (!config.channels?.length || config.channels.includes(id)) && !config.exclude_channels?.includes(id));
}

// Keep the exact preview in the scheduler worker. Neither credentials nor work
// that could silently restart after an update belong in the persistent job queue.
export function createReactionBackfill(
  gate: LocalWorkGate, appDb = getAppStateDb, read = openReadonlyTimelineDb, write = getDb, execute = executeBackfill,
) {
  let pending: {
    id: string; selection: string; channel: string; batch: ReturnType<typeof plan>; expires: number;
  } | undefined;
  let run: BackfillRun | undefined;
  let controller: AbortController | undefined;
  let settled = Promise.resolve();
  let stillAllowed: (() => boolean) | undefined;

  function settingsChanged() {
    if (!stillAllowed) return;
    try {
      if (!stillAllowed()) stop();
    } catch {
      stop();
    }
  }

  function stop() {
    if (run && controller) {
      run.state = "stopping";
      controller.abort();
    }
    return settled;
  }

  async function access(guild: string, options?: Parameters<typeof checkBotAccess>[2]): Promise<BackfillResponse> {
    const target = selection(appDb(), guild);
    const token = getSecret(BOT_SECRET.name);
    if (!token) throw new BackfillError("Save a Discord bot token first.");
    const result = await checkBotAccess(guild, token, options);
    if (token !== getSecret(BOT_SECRET.name)) throw new BackfillError("Bot token changed. Check again.");
    if (JSON.stringify(target) !== JSON.stringify(selection(appDb(), guild))) {
      throw new BackfillError("Discord settings changed. Check again.");
    }
    return { access: result, botRevision: target.botRevision };
  }

  function command(cmd: Exclude<BackfillCommand, { action: "access" }>): BackfillResponse {
    if (cmd.action === "status") return { run, ...botStatus() };
    if (cmd.action === "stop") {
      if (run?.id !== cmd.id) throw new BackfillError("This run is no longer active.");
      stop();
      return { run };
    }
    if (controller) throw new BackfillError("A backfill is already running. Check progress first.");
    if (cmd.action === "start") {
      const preview = pending;
      if (!preview || preview.id !== cmd.id || Date.now() >= preview.expires) {
        throw new BackfillError("Preview expired or replaced. Preview again.");
      }
      const { scope, stats } = preview.batch;
      if (!stats.candidates || JSON.stringify(selection(appDb(), scope.guild)) !== preview.selection) {
        throw new BackfillError("Discord settings changed or no work remains. Preview again.");
      }
      const token = getSecret(BOT_SECRET.name);
      if (!token) throw new BackfillError("Save a Discord bot token first.");
      const db = write();
      stillAllowed = () => JSON.stringify(selection(appDb(), scope.guild)) === preview.selection && getSecret(BOT_SECRET.name) === token;
      pending = undefined;
      controller = new AbortController();
      const signal = controller.signal;
      const current: BackfillRun = {
        id: cmd.id, state: "running", guild: scope.guild, channel: preview.channel, before: scope.before, stats,
      };
      run = current;
      settled = execute(db, preview.batch, token, signal, gate).then(() => {
        current.state = signal.aborted ? "stopped" : "complete";
      }, error => {
        current.state = signal.aborted ? "stopped" : "failed";
        if (!signal.aborted) current.failure = error instanceof BackfillError ? error.message : "Backfill interrupted. Preview again to resume.";
      }).finally(() => {
        stillAllowed = undefined;
        controller = undefined;
        db.close();
      });
      return { run };
    }

    const target = selection(appDb(), cmd.guild);
    const db = read();
    try {
      const ids = availableChannels(db, cmd.guild, target);
      if (cmd.channel !== "all" && !ids.includes(cmd.channel)) {
        throw new BackfillError("No synced channel or thread with this ID on the selected server.");
      }
      const batch = plan(db, {
        excluded: target.config.exclude_channels, skipThreads: target.config.skip_discovery && !target.config.channels?.length,
        guild: cmd.guild, account: target.account, before: backfillCutoff(), channels: cmd.channel === "all" ? ids : [cmd.channel],
      });
      const id = crypto.randomUUID();
      const lifetime = 600_000;
      pending = { id, selection: JSON.stringify(target), channel: cmd.channel, batch, expires: Date.now() + lifetime };
      setTimeout(() => { if (pending?.id === id) pending = undefined; }, lifetime).unref();
      return { preview: { id, stats: batch.stats }, botRevision: target.botRevision };
    } finally {
      db.close();
    }
  }
  return { command, access, stop, settingsChanged };
}
