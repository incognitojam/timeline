import { getSecret } from "../../config/secrets";
import { getDb } from "../../db/schema";
import { getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import type { SyncSource } from "../../sync/types";
import { columns, saveSession, sessionRow, type Item } from "./parser";
import { guidPattern, ids } from "./ids";
import { reconcileActivity } from "./activity";
import { syncArtwork } from "./artwork";

function settings(config: Record<string, unknown> = {}) {
  const users = ids(config.users);
  if (!users.length) throw new Error("Select at least one Jellyfin user ID");
  const libraries = ids(config.libraries ?? []);
  const zone = config.timezone;
  if (typeof zone !== "string" || !zone) throw new Error("Set the Jellyfin server time zone");
  new Intl.DateTimeFormat("en", { timeZone: zone });
  const url = new URL(String(config.url));
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("Invalid Jellyfin server URL");
  const token = getSecret("JELLYFIN_TOKEN", { origin: url.origin });
  if (!token) throw new Error("Set the Jellyfin server token on its Sync page");
  return { users, libraries, zone, base: url.href.replace(/\/$/, ""), token };
}

async function loadItems(
  request: (path: string) => Promise<{ Items: Item[] } | Item[]>,
  user: string,
  itemIds: string[],
  libraries: string[],
) {
  const metadata = new Map<string, Item>();

  const query = new URLSearchParams({
    userId: user,
    ids: itemIds.join(","),
    fields: "ProviderIds,Overview",
    enableUserData: "false",
    recursive: "true",
  });

  const page = await request("/Items?" + query);
  if (Array.isArray(page) || !Array.isArray(page.Items)) throw new Error("Invalid Jellyfin items response");
  for (const item of page.Items) {
    if (typeof item.Id !== "string" || !itemIds.includes(item.Id.replaceAll("-", "").toLowerCase()))
      throw new Error("Unexpected Jellyfin item");
    if (libraries.length) {
      const ancestors = await request("/Items/" + item.Id + "/Ancestors?userId=" + user);
      if (!Array.isArray(ancestors)) throw new Error("Invalid Jellyfin ancestors response");
      if (!ancestors.some((parent) => libraries.includes(parent.Id.replaceAll("-", "").toLowerCase()))) continue;
    }
    const {
      Id,
      Name,
      SeriesName,
      SeriesId,
      ParentIndexNumber,
      IndexNumber,
      ProductionYear,
      ProviderIds,
      RunTimeTicks,
      Overview,
      ImageTags,
      BackdropImageTags,
      ParentBackdropItemId,
      ParentBackdropImageTags,
    } = item;
    // Image fields end up in request and storage paths. A play is worth keeping without them, so one that
    // isn't the documented shape is left out rather than failing the sync.
    const tags = (value: unknown) =>
      Array.isArray(value) && value.every((tag) => typeof tag === "string") ? (value as string[]) : undefined;
    const tagged =
      ImageTags && typeof ImageTags === "object" && Object.values(ImageTags).every((tag) => typeof tag === "string");
    const parent = typeof ParentBackdropItemId === "string" && guidPattern.test(ParentBackdropItemId);
    metadata.set(Id.replaceAll("-", "").toLowerCase(), {
      Id,
      Name,
      SeriesName,
      SeriesId,
      ParentIndexNumber,
      IndexNumber,
      ProductionYear,
      ProviderIds,
      RunTimeTicks,
      Overview,
      ImageTags: tagged ? ImageTags : undefined,
      BackdropImageTags: tags(BackdropImageTags),
      ParentBackdropItemId: parent ? ParentBackdropItemId : undefined,
      ParentBackdropImageTags: parent ? tags(ParentBackdropImageTags) : undefined,
    });
  }
  return metadata;
}

export const jellyfinSyncSource: SyncSource = {
  name: "jellyfin",
  description: "Import movie and episode sessions from Playback Reporting",
  enabled: true,
  defaultInterval: "1d",
  configSchema: [
    { key: "url", type: "string", label: "Server URL", required: true },
    { key: "users", type: "string-list", label: "User IDs to import", required: true },
    { key: "timezone", type: "string", label: "Server time zone", required: true, placeholder: "Europe/London" },
    { key: "libraries", type: "string-list", label: "Library IDs (optional)" },
  ],
  secrets: [
    {
      name: "JELLYFIN_TOKEN",
      label: "Server token",
      description: "An API key from the Jellyfin dashboard. It has administrator rights.",
      boundTo: "url",
    },
  ],
  async canSync(config) {
    try {
      settings(config);
      return null;
    } catch (error) {
      return String(error);
    }
  },
  async sync(options) {
    const started = Date.now();
    let eventsAdded = 0,
      eventsUpdated = 0;
    try {
      const { users, libraries, base, token, zone } = settings(options.config.sources.jellyfin);
      const cooldown = "jellyfin/retry/" + base;
      const retryAt = getSyncState<number>(getAppStateDb(), cooldown);
      if (retryAt && started < retryAt) {
        return {
          source: "jellyfin",
          success: true,
          skipped: true,
          eventsAdded,
          eventsUpdated,
          durationMs: Date.now() - started,
          metadata: { skipReason: "Jellyfin requested a later retry" },
        };
      }
      async function send(path: string, body?: object) {
        const response = await fetch(base + path, {
          method: body ? "POST" : "GET",
          redirect: "error",
          signal: options.signal,
          headers: { Authorization: 'MediaBrowser Token="' + token + '"', "Content-Type": "application/json" },
          body: body && JSON.stringify(body),
        });
        if (response.status === 429 || response.status === 503) {
          const retry = response.headers.get("Retry-After");
          if (retry) {
            const until = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
            if (Number.isFinite(until)) setSyncState(getAppStateDb(), cooldown, until);
          }
        }
        return response;
      }
      async function request(path: string, body?: object) {
        const response = await send(path, body);
        if (!response.ok) throw new Error("Jellyfin HTTP " + response.status);
        // Parse errors quote the body, which a misconfigured server may fill with the request's token.
        return response.json().catch(() => {
          throw new Error("Jellyfin sent a response that is not JSON");
        });
      }
      const { Id: server } = await request("/System/Info/Public");
      if (typeof server !== "string" || !server) throw new Error("Missing Jellyfin server ID");
      using db = getDb();
      for (const user of users) {
        const account = server + "/" + user;
        const key = "jellyfin/sessions/" + account;
        const state = getSyncState<{ lastFull: number; latestDay: string; filter: string }>(getAppStateDb(), key);
        // The last entry names the item fields stored, so a build that stores more rereads every play once.
        const filter = JSON.stringify([libraries.sort(), zone, "overview,images"]);
        const full = !state || state.filter !== filter || started - state.lastFull >= 7 * 86400000;
        let latestDay = full ? "" : state.latestDay;
        if (latestDay && !/^\d{4}-\d{2}-\d{2}$/.test(latestDay)) throw new Error("Invalid Jellyfin checkpoint");
        const since = latestDay ? `AND DateCreated >= date('${latestDay}', '-2 days')` : "";
        let cursor = 0;
        for (;;) {
          const sql = `SELECT rowid AS RowId, ${columns.slice(1).join(", ")}
            FROM PlaybackActivity WHERE UserId='${user}' AND ItemType IN ('Movie','Episode')
            ${since} AND rowid > ${cursor} ORDER BY rowid LIMIT 100`;
          const page = await request("/user_usage_stats/submit_custom_query", {
            CustomQueryString: sql,
            ReplaceUserId: false,
          });
          if (
            !Array.isArray(page.results) ||
            (page.message &&
              !(page.results.length === 0 && page.message.startsWith("Query executed, no data returned.")))
          )
            throw new Error("Playback Reporting query failed");
          if (!page.results.length) break;
          if (JSON.stringify(page.colums) !== JSON.stringify(columns))
            throw new Error("Unexpected Playback Reporting columns");
          const rows = page.results.map((value: unknown) => sessionRow(value, user)) as ReturnType<typeof sessionRow>[];
          const itemIds = [...new Set(rows.map((row) => row.ItemId))];
          const metadata = await loadItems(request, user, itemIds, libraries);
          const changes = db.transaction(() => {
            let added = 0;
            let updated = 0;
            for (const row of rows) {
              const next = Number(row.RowId);
              if (!Number.isSafeInteger(next) || next <= cursor)
                throw new Error("Invalid Playback Reporting row order");
              cursor = next;
              const day = row.DateCreated.slice(0, 10);
              if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Invalid Jellyfin session date");
              if (day > latestDay) latestDay = day;
              const item = metadata.get(row.ItemId);
              if (libraries.length && !item) continue;
              const saved = saveSession(db, account, row, zone, item);
              added += saved.added;
              updated += saved.updated;
            }
            if (added || updated) {
              const activity = reconcileActivity(db, account.toLowerCase(), zone);
              added += activity.eventsAdded;
              updated += activity.eventsUpdated;
            }
            return { added, updated };
          })();
          eventsAdded += changes.added;
          eventsUpdated += changes.updated;
          if (rows.length < 100) break;
        }
        if (full) {
          // Rewrites activity plays stored in an older shape, even for an account with no plugin changes.
          const activity = db.transaction(() => reconcileActivity(db, account.toLowerCase(), zone))();
          eventsAdded += activity.eventsAdded;
          eventsUpdated += activity.eventsUpdated;
        }
        setSyncState(getAppStateDb(), key, { latestDay, lastFull: full ? started : state.lastFull, filter });
      }
      const artwork = await syncArtwork(db, server, send, options.signal);
      return {
        source: "jellyfin",
        success: true,
        eventsAdded,
        eventsUpdated,
        durationMs: Date.now() - started,
        metadata: { artwork },
      };
    } catch (error) {
      return {
        source: "jellyfin",
        success: false,
        eventsAdded,
        eventsUpdated,
        durationMs: Date.now() - started,
        error: String(error),
      };
    }
  },
};
