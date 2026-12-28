import type { CallWaveform } from "@shared/call-waveform";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal, For } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import RecordingPlayer from "./RecordingPlayer";

const recording = { id: 3, duration_ms: 90_000 };
const busy = () => Response.json({ error: "Another waveform is loading" }, { status: 503, headers: { "Retry-After": "2" } });
const waveform: CallWaveform = {
  durationMs: 90_000,
  peaks: [0, 0, 0.1, 0.5, 0.2, 0.1],
  markers: [
    { kind: "ringing", startMs: 1000, endMs: 5800 },
    { kind: "keypad", startMs: 11040, endMs: 12340 },
  ],
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("opens without playback and keeps native, marker, transcript and waveform seeks in sync", async () => {
  const request = vi.fn(async () => Response.json(waveform));
  vi.stubGlobal("fetch", request);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  let transcriptSeek: ((seconds: number) => void) | undefined;
  render(() => <RecordingPlayer recording={recording} waveform playable onSeekReady={fn => { transcriptSeek = fn; }} />);
  const audio = screen.getByLabelText<HTMLAudioElement>("Recording playback");
  expect(screen.queryByRole("button", { name: /waveform/i })).toBeNull();
  const slider = await screen.findByRole("slider", { name: "Seek recording" });
  expect(request).toHaveBeenCalledWith("/api/call-recordings/3/waveform", expect.objectContaining({ credentials: "include" }));
  fireEvent.click(screen.getByRole("button", { name: /Likely ringing 0:01/ }));
  expect(audio.currentTime).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: /Keypad tones 0:11/ }));
  expect(audio.currentTime).toBe(11.04);
  expect(screen.getByRole("button", { name: /Play recording/ })).toHaveTextContent("0:11 / 1:30");
  expect(play).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Play recording/ }));
  expect(audio.currentTime).toBe(11.04);
  fireEvent.click(screen.getByRole("button", { name: /Likely ringing 0:01/ }));
  expect(audio.currentTime).toBe(1);
  fireEvent.input(slider, { target: { value: "33000" } });
  expect(audio.currentTime).toBe(33);
  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(audio.currentTime).toBe(38);
  fireEvent.keyDown(slider, { key: "ArrowLeft" });
  expect(audio.currentTime).toBe(33);
  expect(play).toHaveBeenCalledOnce();
  audio.currentTime = 54;
  fireEvent.timeUpdate(audio);
  expect(slider).toHaveAttribute("aria-valuetext", "0:54 of 1:30");
  transcriptSeek?.(61);
  expect(slider).toHaveValue("61000");
  expect(play).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(1);
});

/** Players for `ids`, scrolled into and out of view by `show`, on a host that answers with `respond`. */
function list(ids: number[], respond: (id: number) => Response | Promise<Response>) {
  vi.useFakeTimers();
  const observers: ((visible: boolean) => void)[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
      observers.push(isIntersecting => cb([{ isIntersecting }]));
    }
    observe() {}
    disconnect() {}
  });
  const request = vi.fn(async (url: string, _init: { signal: AbortSignal }) => respond(Number(url.split("/")[3])));
  vi.stubGlobal("fetch", request);
  render(() => <For each={ids}>{id => <RecordingPlayer recording={{ ...recording, id }} waveform playable />}</For>);
  return {
    request,
    requested: () => request.mock.calls.map(([url]) => Number(url.split("/")[3])),
    show: (id: number, visible = true) => observers[ids.indexOf(id)](visible),
    sliders: () => screen.queryAllByRole("slider").length,
    after: (ms: number) => vi.advanceTimersByTimeAsync(ms),
  };
}

it("shows saved waveforms during another analysis, queues the rest and drops those scrolled past", async () => {
  // The host is analysing 3, has saved 6, and has yet to analyse 4 and 5.
  const analysis = Promise.withResolvers<Response>();
  let analysing = true;
  const { request, requested, show, sliders, after } = list([3, 4, 5, 6], id => {
    if (id === 3) return analysis.promise;
    return analysing && id !== 6 ? busy() : Response.json(waveform);
  });
  await after(0);
  expect(request).not.toHaveBeenCalled();
  for (const id of [3, 4, 5, 6]) show(id);
  await after(0);
  expect(sliders()).toBe(1);
  await after(1_999);
  expect(requested()).toEqual([3, 4, 5, 6]);

  // 4 leaves while waiting, so 5 takes its turn. 3 leaves too, but its analysis has started.
  show(3, false);
  show(4, false);
  await after(1);
  expect(requested()).toEqual([3, 4, 5, 6, 5]);
  expect(request.mock.calls[0][1].signal.aborted).toBe(false);
  analysing = false;
  analysis.resolve(Response.json(waveform));
  await after(2_000);
  expect(sliders()).toBe(3);
  expect(requested()).toEqual([3, 4, 5, 6, 5, 5]);
  show(4);
  await after(0);
  expect(sliders()).toBe(4);
  // A loaded waveform isn't requested again.
  show(6, false);
  show(6);
  await after(0);
  expect(requested()).toEqual([3, 4, 5, 6, 5, 5, 4]);
});

it("asks again on coming back into view instead of waiting in the queue", async () => {
  const saved = new Set<number>();
  const { requested, show, sliders, after } = list([4, 5], id => saved.has(id) ? Response.json(waveform) : busy());
  show(4);
  show(5);
  await after(0);
  show(5, false);
  // Another tab has it analysed; 4 is still waiting at the front of the queue.
  saved.add(5);
  show(5);
  await after(0);
  expect(sliders()).toBe(1);
  expect(requested()).toEqual([4, 5, 5]);
  saved.add(4);
  await after(2_000);
  expect(sliders()).toBe(2);
  expect(requested()).toEqual([4, 5, 5, 4]);
});

it("keeps loading a recording that left and came back during a request", async () => {
  const replies = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
  let sent = 0;
  const { requested, show, sliders, after } = list([4], () => replies[sent++]?.promise ?? Response.json(waveform));
  show(4);
  await after(0);
  for (const reply of replies) {
    show(4, false);
    show(4);
    reply.resolve(busy());
    await after(2_000);
  }
  expect(requested()).toEqual([4, 4, 4]);
  expect(sliders()).toBe(1);
});

it.each([1, 2])("stops asking once a recording leaves during request %i, until it comes back", async leaves => {
  const last = Promise.withResolvers<Response>();
  const { requested, show, sliders, after } = list([4], () => {
    if (requested().length < leaves) return busy();
    return requested().length === leaves ? last.promise : Response.json(waveform);
  });
  show(4);
  await after(2_000);
  show(4, false);
  last.resolve(busy());
  await after(10_000);
  expect(requested()).toHaveLength(leaves);
  show(4);
  await after(0);
  expect(requested()).toHaveLength(leaves + 1);
  expect(sliders()).toBe(1);
});

it("waits out a busy analyser without interrupting playback", async () => {
  vi.useFakeTimers();
  const request = vi.fn()
    .mockResolvedValueOnce(busy())
    .mockResolvedValueOnce(Response.json({ ...waveform, peaks: [0, 0], markers: [] }));
  vi.stubGlobal("fetch", request);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  render(() => <RecordingPlayer recording={recording} waveform playable />);
  fireEvent.click(screen.getByRole("button", { name: /Play recording/ }));
  const audio = screen.getByLabelText<HTMLAudioElement>("Recording playback");
  audio.currentTime = 24;
  fireEvent.timeUpdate(audio);
  await vi.advanceTimersByTimeAsync(1_999);
  expect(request).toHaveBeenCalledOnce();
  expect(screen.queryByText("Retry")).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(screen.getByRole("slider")).toHaveValue("24000");
  expect(screen.getByLabelText("Recording playback")).toBe(audio);
  expect(screen.queryByText("Keypad tones")).toBeNull();
});

it("cancels active requests on a recording change and on unmount", async () => {
  const [id, setId] = createSignal(3);
  const request = vi.fn((_url: string, { signal }: { signal: AbortSignal }) =>
    new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  vi.stubGlobal("fetch", request);
  const view = render(() => <RecordingPlayer recording={{ ...recording, id: id() }} waveform playable />);
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  const firstSignal = request.mock.calls[0][1].signal;
  expect(firstSignal.aborted).toBe(false);
  setId(4);
  expect(firstSignal.aborted).toBe(true);
  expect(screen.getByLabelText("Recording playback")).toHaveAttribute("src", "/api/call-recordings/4/audio");
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  view.unmount();
  expect(request.mock.calls[1][1].signal.aborted).toBe(true);
});

it.each([404, 413, 415, 503])("silently omits unavailable waveforms (%i)", async status => {
  const request = vi.fn(async () => Response.json({ error: "No local recording available" }, { status }));
  vi.stubGlobal("fetch", request);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  render(() => <RecordingPlayer recording={recording} waveform playable />);
  await waitFor(() => expect(screen.queryByText(/Loading waveform/)).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: /Play recording/ }));
  expect(play).toHaveBeenCalledOnce();
  expect(screen.queryByText(/No local recording available|Retry/)).toBeNull();
  expect(request).toHaveBeenCalledOnce();
});

it("allows retry after a network failure", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(Response.json(waveform)));
  render(() => <RecordingPlayer recording={recording} waveform playable />);
  fireEvent.click(await screen.findByText("Retry"));
  await screen.findByRole("slider");
});

it("frees the queue on timeout and lets the next recording load", async () => {
  const stalled = new Promise<Response>(() => {});
  const { requested, show, after } = list([3, 4], id => {
    if (requested().filter(sent => sent === id).length === 1) return busy();
    return id === 3 ? stalled : Response.json(waveform);
  });
  const timeouts: AbortController[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    timeouts.push(new AbortController());
    return timeouts[timeouts.length - 1].signal;
  });
  vi.stubGlobal("fetch", ((send: typeof fetch) => (url: string, init: { signal: AbortSignal }) => Promise.race([
    send(url, init),
    new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))),
  ]))(fetch));
  show(3);
  show(4);
  await after(2_000);
  expect(requested()).toEqual([3, 4, 3]);
  // Two first requests, then 3's turn in the queue.
  timeouts[2].abort();
  await after(0);
  expect(screen.getByText("Retry")).toBeVisible();
  expect(screen.getByRole("slider")).toBeVisible();
  expect(requested()).toEqual([3, 4, 3, 4]);
});

it("offers a retry and keeps the queue moving when a request can't be set up", async () => {
  const { requested, show, sliders, after } = list([3, 4], () => requested().length <= 2 ? busy() : Response.json(waveform));
  show(3);
  show(4);
  await after(0);
  vi.spyOn(AbortSignal, "any").mockImplementationOnce(() => { throw new TypeError("not supported"); });
  await after(2_000);
  expect(sliders()).toBe(1);
  fireEvent.click(screen.getByText("Retry"));
  await after(0);
  expect(sliders()).toBe(2);
});

it("still loads saved waveforms when the host has no decoder", async () => {
  const { show, sliders, after } = list([3, 4], id => id === 3
    ? Response.json({ error: "Waveforms need ffmpeg on the Timeline host" }, { status: 503 })
    : Response.json(waveform));
  show(3);
  await after(0);
  expect(screen.queryByText(/Retry|ffmpeg/)).toBeNull();
  show(4);
  await after(0);
  expect(sliders()).toBe(1);
});
