import type { LocalWorkGate } from "../../jobs/local-work";
import { getSecret, getSecretStatus } from "../../config/secrets";
import { getAppStateDb, getSyncState } from "../../db/app-state";
import { conversationEventEligibilityClause } from "../../db/conversation-types";
import { openReadonlyTimelineDb } from "../../db/readonly";
import { conversationSourceAccountKey, getDb } from "../../db/schema";
import type { Database } from "../../db/sqlite";
import { getSyncSourceRow, parseSyncSourceSettings } from "../../sync/config";
import { backfillCutoff, BackfillError, type BotRequest, checkBotAccess, createBotHold, executeBackfill, plan, snowflake } from "./reaction-backfill";
import { DiscordRequestStoppedError } from "./request-hold";
import { BOT_SECRET, type BackfillChannel, type BackfillCommand, type BackfillResponse, type BackfillRun } from "./shared/backfill";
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
  return { account, config, skipThreads: config.skip_discovery && !config.channels?.length, ...botStatus() };
}

function availableChannels(
  db: Database, guild: string, { account, config, skipThreads }: ReturnType<typeof selection>, channel = "all",
): BackfillChannel[] {
  // Probe only the people on the representative message. Older history is
  // needed only if the latest message has been deleted or hidden.
  const visible = (alias: string) => `${alias}.source_deleted_observed_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM event_people ep WHERE ep.event_id = ${alias}.id AND ep.person IN (SELECT person FROM hidden_people)
  )`;
  const rows = db.query<{ id: string; name: unknown; type: unknown }, string[]>(`
    WITH hidden_people(person) AS MATERIALIZED (
      SELECT i.platform || ':' || i.platform_id FROM contacts c CROSS JOIN identities i
      WHERE c.hidden = 1 AND i.contact_id = c.id
      UNION ALL SELECT 'contact:' || id || ':recording' FROM contacts WHERE hidden = 1
    )
    SELECT cs.conversation_id id, e.raw_data ->> '$._channel.name' name, e.raw_data ->> '$._channel.type' type
    FROM conversation_summaries cs
    JOIN events latest ON latest.id = cs.latest_title_event_id
    JOIN events e ON e.id = CASE WHEN ${visible("latest")} THEN latest.id ELSE (
      SELECT m.id FROM events m
      WHERE m.source = cs.source AND m.source_account = cs.source_account
        AND m.conversation_id IS NOT NULL AND m.conversation_id = cs.conversation_id
        AND ${conversationEventEligibilityClause("m.")} AND ${visible("m")}
      ORDER BY m.timestamp DESC, m.id DESC LIMIT 1
    ) END
    WHERE cs.source = 'discord' AND cs.source_account_key = ?
      ${channel === "all" ? "" : "AND cs.conversation_id = ?"}
      AND latest.type GLOB 'message:guild*' AND json_valid(latest.raw_data) AND latest.raw_data ->> '$._channel.guild_id' = ?
      AND e.type GLOB 'message:guild*' AND json_valid(e.raw_data)
      AND e.raw_data ->> '$._channel.guild_id' = ? AND e.raw_data ->> '$._channel.id' = cs.conversation_id
    ORDER BY e.timestamp DESC, cs.conversation_id
  `).all(conversationSourceAccountKey(account), ...(channel === "all" ? [] : [channel]), guild, guild);
  return rows.flatMap(({ id, name, type }) => {
    const thread = typeof type === "string" && type.includes("Thread");
    if (!snowflake.safeParse(id).success || (config.channels?.length && !config.channels.includes(id)) ||
      config.exclude_channels?.includes(id) || (thread && skipThreads)) return [];
    return [{ id, name: typeof name === "string" && name.trim() ? name.trim() : id, thread }];
  });
}

// Keep the exact preview in the scheduler worker. Neither credentials nor work
// that could silently restart after an update belong in the persistent job queue.
export function createReactionBackfill(
  gate: LocalWorkGate, appDb = getAppStateDb, read = openReadonlyTimelineDb, write = getDb,
  request?: BotRequest, sleep?: (ms: number) => Promise<void>,
) {
  let pending: {
    id: string; selection: string; channel: string; channelName?: string; batch: ReturnType<typeof plan>; expires: number;
  } | undefined;
  let run: BackfillRun | undefined;
  let controller: AbortController | undefined;
  let settled = Promise.resolve();
  let checking = false;
  let bot: { revision: string | null; hold: ReturnType<typeof createBotHold> } | undefined;
  let stillAllowed: (() => boolean) | undefined;

  function ensureIdle() {
    if (controller) throw new BackfillError("A backfill is already running. Check progress first.");
    if (checking) throw new BackfillError("A bot access check is already running.");
  }

  function botHold(revision: string | null) {
    const cooldown = bot?.hold.cooldown;
    if (cooldown) throw new BackfillError(cooldown);
    if (bot?.revision !== revision) bot = { revision, hold: createBotHold() };
    const rejection = bot.hold.rejection;
    if (rejection) throw new BackfillError(rejection.message);
    return bot.hold;
  }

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
    ensureIdle();
    const target = selection(appDb(), guild);
    const token = getSecret(BOT_SECRET.name);
    if (!token) throw new BackfillError("Save a Discord bot token first.");
    const hold = botHold(target.botRevision);
    checking = true;
    const result = await checkBotAccess(guild, token, { request, ...options }, hold).finally(() => { checking = false; });
    if (token !== getSecret(BOT_SECRET.name)) throw new BackfillError("Bot token changed. Check again.");
    if (JSON.stringify(target) !== JSON.stringify(selection(appDb(), guild))) {
      throw new BackfillError("Discord settings changed. Check again.");
    }
    if (!result.joined) return { access: result, botRevision: target.botRevision };
    const db = read();
    try {
      return { access: { joined: true, channels: availableChannels(db, guild, target) }, botRevision: target.botRevision };
    } finally {
      db.close();
    }
  }

  function command(cmd: Exclude<BackfillCommand, { action: "access" }>): BackfillResponse {
    if (cmd.action === "status") return { run, ...botStatus() };
    if (cmd.action === "stop") {
      if (run?.id !== cmd.id) throw new BackfillError("This run is no longer active.");
      stop();
      return { run };
    }
    ensureIdle();
    if (cmd.action === "start") {
      const preview = pending;
      if (!preview || preview.id !== cmd.id || Date.now() >= preview.expires) {
        throw new BackfillError("Preview expired or replaced. Preview again.");
      }
      const { scope, stats } = preview.batch;
      const target = selection(appDb(), scope.guild);
      if (!stats.candidates || JSON.stringify(target) !== preview.selection) {
        throw new BackfillError("Discord settings changed or no work remains. Preview again.");
      }
      const token = getSecret(BOT_SECRET.name);
      if (!token) throw new BackfillError("Save a Discord bot token first.");
      const hold = botHold(target.botRevision);
      const db = write();
      stillAllowed = () => JSON.stringify(selection(appDb(), scope.guild)) === preview.selection && getSecret(BOT_SECRET.name) === token;
      pending = undefined;
      controller = new AbortController();
      const signal = controller.signal;
      const current: BackfillRun = {
        id: cmd.id, state: "running", guild: scope.guild, channel: preview.channel,
        channelName: preview.channelName, before: scope.before, stats,
      };
      run = current;
      settled = executeBackfill(db, preview.batch, token, signal, gate, request, sleep, hold).then(() => {
        current.state = signal.aborted ? "stopped" : "complete";
      }, error => {
        current.state = signal.aborted ? "stopped" : "failed";
        if (!signal.aborted) current.failure = error instanceof BackfillError || error instanceof DiscordRequestStoppedError
          ? error.message : "Backfill interrupted. Preview again to resume.";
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
      const channels = availableChannels(db, cmd.guild, target, cmd.channel);
      const channel = channels.find(c => c.id === cmd.channel);
      if (cmd.channel !== "all" && !channel) {
        throw new BackfillError("No synced channel or thread with this ID on the selected server.");
      }
      const batch = plan(db, {
        excluded: target.config.exclude_channels, skipThreads: target.skipThreads,
        guild: cmd.guild, account: target.account, before: backfillCutoff(), channels: channel ? [channel.id] : channels.map(c => c.id),
      });
      const id = crypto.randomUUID();
      const lifetime = 600_000;
      pending = { id, selection: JSON.stringify(target), channel: cmd.channel, channelName: channel?.name, batch, expires: Date.now() + lifetime };
      setTimeout(() => { if (pending?.id === id) pending = undefined; }, lifetime).unref();
      return { preview: { id, stats: batch.stats }, botRevision: target.botRevision };
    } finally {
      db.close();
    }
  }
  return { command, access, stop, settingsChanged };
}
