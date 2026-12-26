import { randomUUID } from "node:crypto";
import { deleteSecret, getSecret, setSecret } from "../../config/secrets";
import { getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import { conversationTypeClause } from "../../db/conversation-types";
import { hiddenEventExclusionClause } from "../../db/events";
import { wrapDatabase, type QueryExecutor } from "../../db/pool";
import { openReadonlyTimelineDb } from "../../db/readonly";
import { subscriptionSource } from "./refresh";
import { DISCORD_SUBSCRIPTIONS_KEY, type DiscordSubscription } from "./shared/subscription";

interface Follow {
  id: string;
  account: string;
  conversationId: string;
  since: string;
  cursor: number;
  pending: number[];
  rejected: boolean;
  lastAccepted: string | null;
  problem: string | null;
}

function follows() {
  return getSyncState<Follow[]>(getAppStateDb(), DISCORD_SUBSCRIPTIONS_KEY) ?? [];
}

// The worker and web app have separate connections. Never save a stale list
// after awaiting a network request, especially if the owner stopped following.
function change(update: (rows: Follow[]) => boolean) {
  const db = getAppStateDb();
  return db.transaction(() => {
    const rows = follows();
    if (!update(rows)) return false;
    setSyncState(db, DISCORD_SUBSCRIPTIONS_KEY, rows);
    return true;
  }).immediate();
}

function secret(id: string) {
  return `discord-follow-${id}`;
}

// Pin the whole T3 Connect tunnel, not just the shared relay host.
export function discordWebhookBase() {
  const configured = process.env.TIMELINE_T3_WEBHOOK_BASE;
  const base = configured ?? process.env.TIMELINE_SYNC_ALERT_WEBHOOK?.split("/").slice(0, 6).join("/");
  if (!base) return;
  const parsed = URL.parse(base);
  if (parsed?.protocol === "https:" && /^\/v1\/hooks\/[a-f0-9]{16}$/.test(parsed.pathname)
    && base === parsed.origin + parsed.pathname) return base;
}

export function validWebhook(url: string) {
  const base = discordWebhookBase();
  if (!base || !url.startsWith(base + "/")) return false;
  const alertToken = process.env.TIMELINE_SYNC_ALERT_WEBHOOK?.split("/").at(-1);
  if (alertToken && url.endsWith("/" + alertToken)) return false;
  return /^scheduled-task%3A(?:[\w.-]|%3A|%25)+\/[\w-]{43}$/.test(url.slice(base.length + 1));
}

export async function eligibleConversation(db: QueryExecutor, conversationId: string) {
  if (!discordWebhookBase()) return { unavailable: "Set TIMELINE_T3_WEBHOOK_BASE on the Timeline host to enable T3 Connect." };
  const source = await subscriptionSource(db, conversationId);
  if (!source.account) return source;
  const visible = await db.get(`SELECT 1 FROM events e
    WHERE e.source = 'discord' AND e.source_account = ? AND e.conversation_id = ? AND ${conversationTypeClause("e.")}
      AND e.type LIKE 'message:guild%' AND e.source_deleted_observed_at IS NULL
      AND ${hiddenEventExclusionClause("e")} ORDER BY e.timestamp DESC LIMIT 1`, source.account, conversationId);
  return visible ? source : { unavailable: "Choose a visible Discord server channel or thread." };
}

function view(row: Follow): DiscordSubscription {
  return { active: true, id: row.id, lastAccepted: row.lastAccepted, problem: row.problem };
}

export function activeSubscription(conversationId: string) {
  return follows().find(item => item.conversationId === conversationId);
}

export async function subscriptionStatus(db: QueryExecutor, conversationId: string): Promise<DiscordSubscription> {
  const row = activeSubscription(conversationId);
  if (row) return view(row);
  const { unavailable } = await eligibleConversation(db, conversationId);
  return { active: false, unavailable };
}

export async function subscribe(db: QueryExecutor, conversationId: string, webhook: string, refusal?: (account: string) => string | undefined) {
  if (!validWebhook(webhook)) return { error: "Use a new task URL from the configured T3 Connect tunnel." };
  const check = await eligibleConversation(db, conversationId);
  if (!check.account) return { error: check.unavailable };
  const latest = await db.get<{ cursor: number }>("SELECT coalesce(max(id), 0) AS cursor FROM events");
  if (!latest) throw new Error("Cannot determine subscription start");
  const row: Follow = {
    id: randomUUID(), conversationId, account: check.account, since: new Date().toISOString(),
    cursor: latest.cursor, pending: [], rejected: false, lastAccepted: null, problem: null,
  };
  const problem = refusal?.(row.account);
  if (problem) return { error: problem };
  const created = change(rows => {
    if (rows.some(other => other.conversationId === conversationId)) return false;
    const task = webhook.split("/").at(-2);
    if (rows.some(other => getSecret(secret(other.id))?.split("/").at(-2) === task)) return false;
    setSecret(secret(row.id), webhook);
    rows.push(row);
    return true;
  });
  return created ? view(row) : { error: "This conversation or T3 task is already in use. Choose a separate task for each conversation." };
}

export function unsubscribe(conversationId: string, id: string) {
  const stopped = change(rows => {
    const index = rows.findIndex(row => row.conversationId === conversationId && row.id === id);
    if (index < 0) return false;
    rows.splice(index, 1);
    return true;
  });
  // Failure to clean up a credential must never re-enable delivery.
  if (stopped) {
    try {
      deleteSecret(secret(id));
    } catch {
      console.error("[Discord] Delivery stopped but the unused webhook could not be removed");
    }
  }
  return stopped;
}

function save(row: Follow) {
  return change(rows => {
    const index = rows.findIndex(other => other.id === row.id);
    if (index < 0) return false;
    rows[index] = row;
    return true;
  });
}

interface Post {
  id: number;
  visible: number;
  time: string;
  author: string;
  text: string;
}

async function deliver(db: QueryExecutor, row: Follow, signal: AbortSignal) {
  const check = await subscriptionSource(db, row.conversationId);
  const hook = getSecret(secret(row.id));
  if (check.account !== row.account || !hook || !validWebhook(hook)) {
    return "Delivery paused. Check Discord sync and the T3 connection.";
  }
  // Event IDs track insertion order even when sync collects late messages.
  // The time floor separately excludes old posts backfilled after setup.
  const posts = await db.query<Post>(`
    SELECT e.id, (${hiddenEventExclusionClause("e")}) AS visible, e.timestamp AS time, e.raw_data ->> '$.author.username' AS author,
      coalesce(nullif(e.raw_data ->> '$.content', ''), '[No text]') AS text
    FROM events e INDEXED BY idx_events_conversation_id
    WHERE e.source = 'discord' AND e.source_account = ? AND e.conversation_id = ? AND ${conversationTypeClause("e.")}
      AND e.type LIKE 'message:guild%' AND e.type <> 'message:guild:call'
      AND e.import_batch GLOB 'discord-api-*' AND e.source_deleted_observed_at IS NULL
      AND e.timestamp >= ? AND julianday(e.timestamp) > julianday(?)
      AND CAST(e.source_id AS INTEGER) <= CAST(? AS INTEGER)
      AND ${row.pending.length ? "e.id IN (SELECT value FROM json_each(?))" : "e.id > ?"}
    ORDER BY e.id LIMIT 10`, row.account, row.conversationId, row.since.slice(0, 10), row.since,
    check.through, row.pending.length ? JSON.stringify(row.pending) : row.cursor);
  const last = posts.at(-1);
  if (!last && !row.pending.length) return null;
  // A retry can shrink if posts are hidden or deleted. Never add a post to
  // the original batch, even if a previously hidden contact is now visible.
  if (last && !row.pending.length) row.cursor = last.id;
  const visible = posts.filter(post => post.visible);
  row.pending = visible.map(post => post.id);
  if (visible.length) {
    if (!save(row)) return null;
    const messages = visible.sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
      .map(({ time, author, text }) => ({ time, author, text }));
    const response = await fetch(hook, {
      method: "POST", redirect: "error", credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deliveryId: `${row.id}:${row.cursor}`, messages }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }).catch(() => null); // Transport errors can contain the webhook URL.
    if (!response) return "Couldn’t reach T3. Timeline will retry.";
    void response.body?.cancel().catch(() => {});
    if (response.status >= 400 && response.status < 500 && ![408, 409, 429].includes(response.status)) {
      row.rejected = true;
      return "T3 rejected this webhook. Stop following and connect a new task to resume.";
    }
    if (!response.ok) return "T3 rejected the batch. Timeline will retry.";
    row.lastAccepted = new Date().toISOString();
  }
  row.pending = [];
  row.problem = null;
  save(row);
  return null;
}

export async function deliverDiscordPosts(signal: AbortSignal) {
  const rows = follows();
  if (!rows.length) return;
  const connection = openReadonlyTimelineDb();
  try {
    const db = wrapDatabase(connection);
    for (const row of rows) {
      if (signal.aborted) return;
      if (row.rejected) continue;
      const problem = await deliver(db, row, signal).catch(() => {
        console.error("[Discord] Could not read or save subscription data");
        return "Couldn’t process the subscription. Check Timeline’s storage and permissions.";
      });
      if (!signal.aborted && row.problem !== problem) save({ ...row, problem });
    }
  } finally {
    connection.close();
  }
}
