import { Show, createMemo, createSignal, onMount } from "solid-js";
import { readRecording } from "@platforms/call-recordings/shared/recording";
import type { CallWaveform } from "@shared/call-waveform";
import { fetchAuthStatus, fetchCallWaveform, signalAuthRequired } from "../../lib/api";
import { formatPlaybackTime } from "../../lib/format";
import type { TimelineEvent } from "../../lib/types";
import { IconPlayArrow } from "../../ui/icons";
import RecordingWaveform from "./RecordingWaveform";

interface PlayerProps {
  recording: Pick<TimelineEvent, "id" | "duration_ms"> & { raw_data?: string; unplayable?: string | null };
  playable?: boolean;
  waveform?: "on-demand" | "open";
  onSeekReady?: (seek: (seconds: number) => void) => void;
}

/** A recording's audio player, or why it can't play. */
export default function RecordingPlayer(props: PlayerProps) {
  return <Show when={props.recording.id} keyed>{id => <Player {...props} id={id} />}</Show>;
}

function Player(props: PlayerProps & { id: number }) {
  const recording = createMemo(() => props.playable ? null : readRecording(props.recording.raw_data));
  /** Set when the audio failed to load, such as while the service was down; trying again mounts a new player. */
  const [loadFailed, setLoadFailed] = createSignal(false);
  /** Set once played: until then a button shows the length, which the native controls can't know without loading the audio. */
  const [started, setStarted] = createSignal(false);
  const [showWaveform, setShowWaveform] = createSignal<boolean>();
  const expanded = () => props.waveform && (showWaveform() ?? (props.waveform === "open" || started()));
  let cached: CallWaveform | undefined;
  const loadWaveform = async (signal: AbortSignal) => {
    if (cached) return cached;
    const result = await fetchCallWaveform(props.id, signal);
    signal.throwIfAborted();
    if (!("error" in result)) cached = result;
    else if (!result.retry && props.waveform === "on-demand" && showWaveform() === undefined) {
      // Keep routine playback quiet. Explicit requests still explain why analysis is unavailable.
      setShowWaveform(false);
    }
    return result;
  };
  const [positionMs, setPositionMs] = createSignal(0);
  const length = () => props.recording.duration_ms || 0;
  const width = () => props.waveform ? "min-w-0 flex-[1_1_11rem]" : "w-full";
  let audio: HTMLAudioElement | undefined;
  const seek = (ms: number) => {
    setPositionMs(ms);
    if (audio) audio.currentTime = ms / 1000;
  };
  const play = (seconds?: number) => {
    if (loadFailed()) setLoadFailed(false);
    if (!audio) return;
    setStarted(true);
    if (seconds !== undefined) seek(seconds * 1000);
    else audio.focus();
    void audio.play().catch(() => {}); // Load failures show through onError.
  };
  props.onSeekReady?.(play);
  const retry = () => {
    setStarted(true);
    setLoadFailed(false);
    audio?.focus();
  };
  const audioFailed = () => {
    setPositionMs(0);
    setLoadFailed(true);
    // The browser fetches the audio itself, so a lapsed session shows up only as a failed load.
    fetchAuthStatus()
      .then((status) => {
        if (status.authEnabled && !status.authenticated) signalAuthRequired();
      })
      .catch(() => {}); // The service is unreachable: the message and its retry cover that.
  };

  return (
    <Show
      when={props.playable || recording()?.playable}
      fallback={
        <Show when={recording() ?? (props.playable === false ? { unplayable_reason: props.recording.unplayable } : null)}>
          {(rec) => (
            <p class="text-xs text-muted-foreground mt-1">
              Can't be played in a browser
              <Show when={rec().unplayable_reason}>{(reason) => <>: {reason()}</>}</Show>
            </p>
          )}
        </Show>
      }
    >
      <Show
        when={!loadFailed()}
        fallback={
          <p role="status" class="text-xs text-muted-foreground mt-1">
            The recording's audio didn't load.{" "}
            <button type="button" class="font-medium hover:text-primary hover:underline" onClick={retry}>
              Try again
            </button>
          </p>
        }
      >
        <div class={props.waveform ? "flex flex-wrap items-center justify-between gap-x-3" : "contents"}>
          <Show when={!started() && length()}>
            {(ms) => (
              <button
                type="button"
                class={`mt-2 flex h-8 ${width()} max-w-md items-center gap-1 rounded-full bg-muted px-2 text-sm tabular-nums text-muted-foreground hover:text-foreground`}
                aria-label={`Play recording, ${formatPlaybackTime(ms())} long`}
                onClick={() => play()}
              >
                <IconPlayArrow class="size-6 text-foreground" />
                <Show when={expanded()}>{formatPlaybackTime(positionMs())} / </Show>
                {formatPlaybackTime(ms())}
              </button>
            )}
          </Show>
          <audio
            ref={(el) => {
              audio = el;
              onMount(() => {
                // Solid clones this element from a template, so it starts out in the template's
                // window-less document. Chromium refuses a source set there and doesn't retry
                // once the element is on the page, so the source is set only now.
                el.setAttribute("src", `/api/call-recordings/${props.id}/audio`);
              });
            }}
            class={started() || !length() ? `mt-2 ${width()} max-w-md h-8` : "hidden"}
            aria-label="Recording playback"
            controls
            // Loading even the length would read the whole file on the service, for every
            // recording on the page, so the button shows the recording's own length until play.
            preload="none"
            onPlay={() => setStarted(true)}
            onTimeUpdate={event => setPositionMs(event.currentTarget.currentTime * 1000)}
            onError={audioFailed}
          />
          <Show when={props.waveform}>
            <button type="button" class="mt-2 py-1 text-xs text-primary hover:underline" aria-expanded={expanded()}
              onClick={() => setShowWaveform(!expanded())}>
              {expanded() ? "Hide waveform" : "Waveform"}
            </button>
          </Show>
        </div>
        <Show when={expanded()}>
          <RecordingWaveform load={loadWaveform} positionMs={positionMs()} seek={seek} />
        </Show>
      </Show>
    </Show>
  );
}
