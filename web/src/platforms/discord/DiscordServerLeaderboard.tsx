import { isDiscordLeaderboardPeriod } from "@platforms/discord/shared/servers";
import { A } from "@solidjs/router";
import { createSignal, For, Match, Show, Switch } from "solid-js";
import type { DiscordLeaderboardPeriod, DiscordServerParticipant } from "../../lib/api";
import { getInitials } from "../../lib/format";
import { useDiscordServerLeaderboard } from "../../lib/queries";
import { buildContactsUrl } from "../../lib/routes";
import { getSourceColorValue } from "../../lib/source-styles";
import { staleContentClass } from "../../lib/stale-content";
import SegmentedControl, { type SegmentedControlOption } from "../../ui/SegmentedControl";

const DISCORD = getSourceColorValue("discord");
const COLLAPSED_ROWS = 15;

type LeaderboardMetric = "messages" | "words";

const METRIC_OPTIONS: SegmentedControlOption<LeaderboardMetric>[] = [
  { value: "messages", label: "Messages" },
  { value: "words", label: "Words" },
];

function periodLabel(period: DiscordLeaderboardPeriod): string {
  if (period === "all") return "All time";
  if (period === "12m") return "Last 12 months";
  return period;
}

// Sentence-friendly form of each range, for empty-state copy.
function periodPhrase(period: DiscordLeaderboardPeriod): string {
  if (period === "all") return "yet";
  if (period === "12m") return "in the last 12 months";
  return `in ${period}`;
}

function ParticipantRow(props: { participant: DiscordServerParticipant; value: number; max: number }) {
  const pct = () => (props.max > 0 ? Math.max(4, (props.value / props.max) * 100) : 0);
  const row = (
    <div class="flex items-center gap-2">
      <Show
        when={props.participant.avatarUrl}
        fallback={
          <div
            class="w-6 h-6 rounded-full shrink-0 flex items-center justify-center text-[10px] font-semibold text-white"
            style={{ "background-color": DISCORD }}
          >
            {getInitials(props.participant.name)}
          </div>
        }
      >
        {(url) => <img src={url()} alt="" class="w-6 h-6 rounded-full shrink-0 object-cover" />}
      </Show>
      <div class="flex-1 min-w-0">
        <div class="flex items-baseline justify-between gap-2">
          <span class="text-sm truncate">{props.participant.name}</span>
          <span class="text-xs text-muted-foreground font-mono tabular-nums shrink-0">
            {props.value.toLocaleString()}
          </span>
        </div>
        <div class="mt-1 h-1 rounded-full bg-accent overflow-hidden">
          <div class="h-full rounded-full" style={{ width: `${pct()}%`, "background-color": DISCORD }} />
        </div>
      </div>
    </div>
  );
  return (
    <Show when={props.participant.contactId} fallback={row}>
      {(cid) => (
        <A href={buildContactsUrl({ id: cid() })} class="block hover:opacity-80 transition-opacity">
          {row}
        </A>
      )}
    </Show>
  );
}

/**
 * Who has sent the most messages or words in a Discord server, over all time,
 * the trailing 12 months, or any calendar year with activity.
 */
export default function DiscordServerLeaderboard(props: {
  guildId: string;
  /** The server's monthly activity (`YYYY-MM`), which decides the years on offer. */
  activityByMonth: { month: string; count: number }[];
}) {
  const [period, setPeriod] = createSignal<DiscordLeaderboardPeriod>("all");
  const [metric, setMetric] = createSignal<LeaderboardMetric>("messages");
  const [expanded, setExpanded] = createSignal(false);
  const leaderboardQuery = useDiscordServerLeaderboard(() => props.guildId, period);

  const periods = (): DiscordLeaderboardPeriod[] => {
    const years = new Set<string>();
    for (const m of props.activityByMonth) {
      if (m.count > 0) years.add(m.month.slice(0, 4));
    }
    return ["all", "12m", ...[...years].sort().reverse().filter(isDiscordLeaderboardPeriod)];
  };

  // Guard on isPending so a first load shows the skeleton instead of
  // suspending the route.
  const ranked = (): DiscordServerParticipant[] | undefined => {
    if (leaderboardQuery.isPending) return undefined;
    const participants = leaderboardQuery.data?.participants;
    if (!participants) return undefined;
    const key = metric();
    return [...participants].sort((a, b) => b[key] - a[key] || a.name.localeCompare(b.name));
  };
  const visible = () => {
    const rows = ranked() ?? [];
    return expanded() ? rows : rows.slice(0, COLLAPSED_ROWS);
  };
  const max = () => ranked()?.[0]?.[metric()] ?? 0;
  const total = (key: LeaderboardMetric) => (ranked() ?? []).reduce((sum, p) => sum + p[key], 0);

  return (
    <div>
      <h3 class="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-3">Top participants</h3>
      <div class="flex flex-col gap-2 mb-3">
        <SegmentedControl
          label="Rank by"
          options={METRIC_OPTIONS}
          value={metric()}
          onChange={(value) => setMetric(value)}
          fill
        />
        <select
          value={period()}
          onChange={(e) => {
            const value = e.currentTarget.value;
            if (isDiscordLeaderboardPeriod(value)) setPeriod(value);
          }}
          aria-label="Time range"
          class="h-8 px-2 rounded-sm border border-border bg-background text-sm focus:outline-none focus:ring-1 focus:ring-primary"
        >
          <For each={periods()}>{(p) => <option value={p}>{periodLabel(p)}</option>}</For>
        </select>
      </div>

      <Switch>
        <Match when={leaderboardQuery.isPending}>
          <div class="space-y-3" aria-busy="true">
            <For each={[0, 1, 2, 3, 4]}>
              {() => (
                <div class="flex items-center gap-2">
                  <div class="w-6 h-6 rounded-full bg-accent animate-pulse motion-reduce:animate-none shrink-0" />
                  <div class="flex-1 h-3 rounded-sm bg-accent animate-pulse motion-reduce:animate-none" />
                </div>
              )}
            </For>
          </div>
        </Match>

        <Match when={leaderboardQuery.isLoadingError}>
          <p class="text-sm text-red-500">Failed to load participants.</p>
        </Match>

        <Match when={ranked()}>
          {(rows) => (
            <div
              class={staleContentClass(leaderboardQuery.isPlaceholderData)}
              aria-busy={leaderboardQuery.isPlaceholderData}
            >
              <Show
                when={rows().length > 0}
                fallback={<p class="text-sm text-muted-foreground">No messages {periodPhrase(period())}.</p>}
              >
                <p class="text-xs text-muted-foreground mb-3">
                  <span class="font-mono tabular-nums">{total("messages").toLocaleString()}</span> messages ·{" "}
                  <span class="font-mono tabular-nums">{total("words").toLocaleString()}</span> words
                </p>
                <div class="space-y-2">
                  <For each={visible()}>
                    {(p) => <ParticipantRow participant={p} value={p[metric()]} max={max()} />}
                  </For>
                </div>
                <Show when={rows().length > COLLAPSED_ROWS}>
                  <button
                    type="button"
                    class="mt-3 text-xs text-primary hover:underline rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
                    onClick={() => setExpanded(!expanded())}
                  >
                    {expanded() ? "Show fewer" : `Show all ${rows().length}`}
                  </button>
                </Show>
              </Show>
            </div>
          )}
        </Match>
      </Switch>
    </div>
  );
}
