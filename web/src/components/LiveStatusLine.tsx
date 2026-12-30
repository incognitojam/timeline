import { describeLiveStatus, type LiveStatus } from "@shared/live-status";
import { Show } from "solid-js";
import { formatRelativeTime } from "../lib/format";

const TONE: Record<LiveStatus["state"], string> = {
  live: "text-green-400",
  connecting: "text-muted-foreground",
  reconnecting: "text-yellow-800 dark:text-yellow-400",
  phone_not_responding: "text-yellow-800 dark:text-yellow-400",
  restarting: "text-yellow-800 dark:text-yellow-400",
  repair_needed: "text-red-400",
};

/** A source's live connection, when it holds one. */
export default function LiveStatusLine(props: { status: LiveStatus | null | undefined; class?: string }) {
  return (
    <Show when={props.status}>
      {(status) => (
        <div class={`text-xs ${TONE[status().state]} ${props.class ?? ""}`}>
          {status().state === "phone_not_responding"
            ? describeLiveStatus(status(), iso => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }))
            : `Live updates: ${describeLiveStatus(status(), formatRelativeTime)}`}
        </div>
      )}
    </Show>
  );
}
