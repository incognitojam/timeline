import type { CallMarker, CallWaveform } from "@shared/call-waveform";
import { createEffect, createSignal, For, onCleanup, onMount, Show, untrack } from "solid-js";
import { fetchCallWaveform } from "../../lib/api";
import { formatPlaybackTime } from "../../lib/format";

const markerStyles = {
  ringing: { label: "Likely ringing", color: "text-teal-700 dark:text-teal-300" },
  keypad: { label: "Keypad tones", color: "text-amber-700 dark:text-amber-300" },
} satisfies Record<CallMarker["kind"], { label: string; color: string }>;

// One SVG path. Keep the taller peak in each pair so brief sounds remain visible.
function bars(peaks: number[]) {
  const maximum = Math.max(0.01, ...peaks);
  let path = "";
  for (let i = 0; i < peaks.length; i += 2) {
    const peak = Math.max(peaks[i], peaks[i + 1] ?? 0);
    const height = Math.max(1, Math.round(27 * Math.sqrt(peak / maximum)));
    path += `M${i + 1} ${30 - height}v${2 * height}`;
  }
  return path;
}

// The Timeline host analyses one call at a time. Each player asks once straight
// away, so saved waveforms never wait, then queues here if the host is busy.
let pending = Promise.resolve();
// Bound the wait even on a stalled connection. Allow another tab's analysis
// and then our own to finish (up to 25 seconds each).
const MAX_WAIT_MS = 60_000;

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (ms <= 0 || signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

export default function RecordingWaveform(props: {
  id: number;
  positionMs: number;
  seek: (ms: number) => void;
}) {
  let container: HTMLDivElement | undefined;
  const [visible, setVisible] = createSignal(false);
  const [data, setData] = createSignal<CallWaveform | "failed" | "unavailable">();
  const controller = new AbortController();
  const { signal } = controller;
  // This player's place in the queue.
  let place: object | undefined;
  onCleanup(() => {
    controller.abort();
    place = undefined;
  });
  let observer: IntersectionObserver | undefined;
  onMount(() => {
    if (!container || typeof IntersectionObserver === "undefined") return setVisible(true);
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) setVisible(entry.isIntersecting);
    }, { rootMargin: "100px 0px" });
    observer.observe(container);
    onCleanup(() => observer?.disconnect());
  });
  let asking = false;
  /** Returns when to ask again if the host is busy. Never rejects, which would stop the queue. */
  const ask = async (deadline: number) => {
    asking = true;
    try {
      const timeout = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
      const result = await fetchCallWaveform(props.id, AbortSignal.any([signal, timeout]));
      if (signal.aborted) return;
      if (typeof result === "number") return Date.now() + result * 1000;
      observer?.disconnect();
      setData(result ?? "unavailable");
    } catch {
      if (!signal.aborted) setData("failed");
    } finally {
      asking = false;
    }
  };
  const load = async () => {
    let retryAt = await ask(Date.now() + MAX_WAIT_MS);
    if (retryAt === undefined || !visible()) return;
    const mine = {};
    place = mine;
    pending = pending.then(async () => {
      const deadline = Date.now() + MAX_WAIT_MS;
      while (place === mine && retryAt !== undefined) {
        await sleep(Math.min(retryAt, deadline) - Date.now(), signal);
        if (place !== mine) return;
        retryAt = await ask(deadline);
        if (!visible()) break;
      }
      if (place === mine) place = undefined;
    });
  };
  createEffect(() => {
    if (!visible()) {
      // Scrolled past: leave the queue, and ask again on coming back. A request
      // already sent may be decoding, so let it finish.
      if (!asking) place = undefined;
    } else if (data() === undefined && !asking && !place) void untrack(load);
  });

  return (
    <div ref={container} class="order-last mt-2 w-full text-xs text-muted-foreground tabular-nums empty:hidden">
      <Show when={data()} keyed fallback={<div class="flex h-16 items-center" aria-busy="true">Loading waveform…</div>}>
        {result => {
          if (result === "unavailable") return null;
          if (result === "failed") return (
            <p role="status">Could not load waveform.{" "}
              <button type="button" class="text-primary hover:underline" onClick={() => setData(undefined)}>Retry</button>
            </p>
          );
          const percent = (ms: number) => `${100 * ms / result.durationMs}%`;
          const position = () => Math.min(props.positionMs, result.durationMs);
          const jump = (event: KeyboardEvent) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            event.preventDefault();
            const step = Math.min(5000, result.durationMs / 10);
            const ms = position() + (event.key === "ArrowRight" ? step : -step);
            props.seek(Math.min(result.durationMs, Math.max(0, ms)));
          };
          return (
            <>
              <div class="relative h-16 overflow-hidden rounded-sm focus-within:ring-2 focus-within:ring-ring">
                <For each={result.markers}>{marker =>
                  <span aria-hidden="true" class={`absolute inset-y-0 min-w-1 rounded-sm border-b-3 bg-current/15 ${markerStyles[marker.kind].color}`}
                    style={{ left: percent(marker.startMs), width: percent(marker.endMs - marker.startMs) }} />
                }</For>
                <svg aria-hidden="true" class="absolute inset-0 size-full" viewBox={`0 0 ${result.peaks.length} 60`} preserveAspectRatio="none">
                  <path d={bars(result.peaks)} stroke="currentColor" stroke-opacity=".82" stroke-width="1.4" stroke-linecap="round" />
                </svg>
                <span aria-hidden="true" class="absolute inset-y-0 w-0.5 rounded-full bg-foreground"
                  style={{ left: `min(${percent(position())}, 100% - 2px)` }} />
                <input onKeyDown={jump} type="range" min="0" max={result.durationMs} step="100" value={position()}
                  class="absolute inset-0 size-full cursor-pointer appearance-none opacity-0 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-px [&::-moz-range-thumb]:w-px"
                  aria-label="Seek recording" aria-valuetext={`${formatPlaybackTime(position())} of ${formatPlaybackTime(result.durationMs)}`}
                  onInput={event => props.seek(event.currentTarget.valueAsNumber)} />
              </div>
              <div class="flex max-h-24 flex-wrap gap-x-4 overflow-y-auto">
                <For each={result.markers}>{marker => {
                  const { label, color } = markerStyles[marker.kind];
                  return (
                    <button type="button" class="flex items-center gap-1.5 py-2 hover:underline focus-visible:outline-offset-[-2px]"
                      aria-label={`Jump to ${label} ${formatPlaybackTime(marker.startMs)}`}
                      title={`${formatPlaybackTime(marker.startMs)} – ${formatPlaybackTime(marker.endMs)}`}
                      onClick={() => props.seek(marker.startMs)}>
                      <span aria-hidden="true" class={`size-2 rounded-xs bg-current ${color}`} />
                      <span class="font-medium text-foreground">{label}</span>
                      {formatPlaybackTime(marker.startMs)}
                    </button>
                  );
                }}</For>
              </div>
            </>
          );
        }}
      </Show>
    </div>
  );
}
