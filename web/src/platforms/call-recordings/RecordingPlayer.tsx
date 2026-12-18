import { Show, batch, createMemo, createSignal, onMount } from "solid-js";
import { readRecording } from "@platforms/call-recordings/shared/recording";
import { fetchAuthStatus, signalAuthRequired } from "../../lib/api";
import { formatPlaybackTime } from "../../lib/format";
import type { TimelineEvent } from "../../lib/types";
import { IconPlayArrow } from "../../ui/icons";
import RecordingWaveform from "./RecordingWaveform";

export interface RecordingPosition {
  seconds: () => number;
  seekCount: () => number;
}

interface PlayerProps {
  recording: Pick<TimelineEvent, "id" | "duration_ms"> & { raw_data?: string; unplayable?: string | null };
  playable?: boolean;
  waveform?: boolean;
  clock?: { zone: string; format: (seconds: number) => string } | null;
  onSeekReady?: (seek: (seconds: number) => void, position: RecordingPosition) => void;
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
  const [positionMs, setPositionMs] = createSignal(0);
  const [seekCount, setSeekCount] = createSignal(0);
  const seconds = () => positionMs() / 1000;
  const length = () => props.recording.duration_ms || 0;
  let audio: HTMLAudioElement | undefined;
  const sought = (ms: number) => batch(() => {
    setPositionMs(ms);
    setSeekCount(n => n + 1);
  });
  const seek = (ms: number) => {
    // With preload="none", a seek before play doesn't fire a native seeking event.
    sought(ms);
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
  props.onSeekReady?.(play, { seconds, seekCount });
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
        <Show when={!started() && length()}>
          {(ms) => (
            <button
              type="button"
              class="mt-2 flex h-8 w-full min-w-0 max-w-md flex-[1_1_11rem] items-center gap-1 rounded-full bg-muted px-2 text-sm tabular-nums text-muted-foreground hover:text-foreground"
              aria-label={`Play recording, ${formatPlaybackTime(ms())} long`}
              onClick={() => play()}
            >
              <IconPlayArrow class="size-6 text-foreground" />
              <Show when={props.waveform}>{formatPlaybackTime(positionMs())} / </Show>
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
          class={started() || !length() ? "mt-2 w-full min-w-0 max-w-md flex-[1_1_11rem] h-8" : "hidden"}
          aria-label="Recording playback"
          controls
          // Loading even the length would read the whole file on the service, for every
          // recording on the page, so the button shows the recording's own length until play.
          preload="none"
          onPlay={() => setStarted(true)}
          onSeeking={event => sought(event.currentTarget.currentTime * 1000)}
          onTimeUpdate={event => setPositionMs(event.currentTarget.currentTime * 1000)}
          onError={audioFailed}
        />
        <Show when={props.clock === null}>
          <span class="mt-2 text-xs text-muted-foreground">Recording time unavailable</span>
        </Show>
        <Show when={props.clock?.format(seconds())}>
          {time => (
            <time class="mt-2 font-mono text-sm tabular-nums text-muted-foreground" aria-label="Recording time"
              title={props.clock?.zone} datetime={time()}>
              {time()}
            </time>
          )}
        </Show>
        <Show when={props.waveform}>
          <RecordingWaveform id={props.id} positionMs={positionMs()} seek={seek} />
        </Show>
      </Show>
    </Show>
  );
}
