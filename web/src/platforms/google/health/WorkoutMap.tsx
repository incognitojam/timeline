import type { WorkoutRoute } from "@platforms/google/health/shared/exercise";
import { createSignal, onCleanup, Show } from "solid-js";
import RouteOutline from "../../../components/map/RouteOutline";
import { fetchWorkoutRoute } from "../../../lib/api";

export default function WorkoutMap(props: { id: number; source: string }) {
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const [tracks, setTracks] = createSignal<WorkoutRoute>();
  const [status, setStatus] = createSignal<"loading" | "failed" | "done">("loading");
  async function load() {
    setStatus("loading");
    try {
      const result = await fetchWorkoutRoute(props.id, controller.signal);
      if (controller.signal.aborted) return;
      const lines = result.tracks?.filter(line => line.length > 1);
      if (lines?.length) setTracks(lines);
      setStatus("done");
    } catch {
      if (!controller.signal.aborted) setStatus("failed");
    }
  }
  void load();

  return (
    <>
      <Show when={status() === "loading"}>
        <p class="journey-thumbnail self-center text-center" role="status">Loading route…</p>
      </Show>
      <Show when={status() === "failed"}>
        <p class="mt-2" role="status">
          Could not load route. <button type="button" class="text-primary hover:underline" onClick={load}>Retry</button>
        </p>
      </Show>
      <Show when={tracks()} keyed>
        {lines => <RouteOutline source={props.source} id={props.id} kind="workout" tracks={lines} />}
      </Show>
    </>
  );
}
