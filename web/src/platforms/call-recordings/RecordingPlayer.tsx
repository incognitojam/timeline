import { Show, createMemo, createSignal, onMount } from "solid-js";
import { readRecording } from "@platforms/call-recordings/shared/recording";
import { fetchAuthStatus, signalAuthRequired } from "../../lib/api";
import type { TimelineEvent } from "../../lib/types";

/** A call recording's audio player, or why it can't play. */
export default function RecordingPlayer(props: { recording: TimelineEvent }) {
  const recording = createMemo(() => readRecording(props.recording.raw_data));
  /** Set when the audio failed to load, such as while the service was down; trying again mounts a new player. */
  const [loadFailed, setLoadFailed] = createSignal(false);
  let retried = false;
  const retry = () => {
    retried = true;
    setLoadFailed(false);
  };
  const audioFailed = () => {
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
      when={recording()?.playable}
      fallback={
        <Show when={recording()}>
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
        <audio
          ref={(el) =>
            onMount(() => {
              // Solid clones this element from a template, so it starts out in the template's
              // window-less document. Chromium refuses a source set there and doesn't retry
              // once the element is on the page, so the source is set only now.
              el.setAttribute("src", `/api/call-recordings/${props.recording.id}/audio`);
              if (retried) el.focus();
            })
          }
          class="mt-2 w-full max-w-md h-8"
          controls
          preload="none"
          onError={audioFailed}
        />
      </Show>
    </Show>
  );
}
