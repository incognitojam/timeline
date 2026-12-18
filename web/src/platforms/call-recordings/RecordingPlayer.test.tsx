import type { CallWaveform } from "@shared/call-waveform";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import RecordingPlayer from "./RecordingPlayer";

const recording = { id: 3, duration_ms: 90_000 };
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

it("defers offscreen recordings, serialises visible requests and drops stale work", async () => {
  const observers: ((visible: boolean) => void)[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
      observers.push(isIntersecting => cb([{ isIntersecting }]));
    }
    observe() {}
    disconnect() {}
  });
  const first = Promise.withResolvers<Response>();
  const request = vi.fn().mockReturnValueOnce(first.promise).mockImplementation(async () => Response.json(waveform));
  vi.stubGlobal("fetch", request);
  render(() => <>
    <RecordingPlayer recording={recording} waveform playable />
    <RecordingPlayer recording={{ ...recording, id: 4 }} waveform playable />
    <RecordingPlayer recording={{ ...recording, id: 5 }} waveform playable />
  </>);
  await Promise.resolve();
  expect(request).not.toHaveBeenCalled();
  observers[0](true);
  observers[1](true);
  observers[2](true);
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  observers[0](false);
  observers[1](false);
  expect(request.mock.calls[0][1].signal.aborted).toBe(false);
  first.resolve(Response.json(waveform));
  await waitFor(() => expect(screen.getAllByRole("slider")).toHaveLength(2));
  expect(request.mock.calls.map(([url]) => url)).toEqual(["/api/call-recordings/3/waveform", "/api/call-recordings/5/waveform"]);
  observers[0](false);
  observers[0](true);
  observers[1](true);
  await waitFor(() => expect(screen.getAllByRole("slider")).toHaveLength(3));
  expect(request).toHaveBeenCalledTimes(3);
});

it("waits out a busy analyser without interrupting playback", async () => {
  vi.useFakeTimers();
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "Busy" }, { status: 503, headers: { "Retry-After": "2" } }))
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
  const timeout = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
  const request = vi.fn().mockImplementationOnce((_url: string, { signal }: { signal: AbortSignal }) =>
    new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))))
    .mockResolvedValueOnce(Response.json(waveform));
  vi.stubGlobal("fetch", request);
  render(() => <>
    <RecordingPlayer recording={recording} waveform playable />
    <RecordingPlayer recording={{ ...recording, id: 4 }} waveform playable />
  </>);
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  timeout.abort();
  await screen.findByText("Retry");
  await screen.findByRole("slider");
});

it("briefly remembers a missing host decoder across cards", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2025-01-01"));
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "Waveforms need ffmpeg on the Timeline host" }, { status: 503 }))
    .mockResolvedValueOnce(Response.json(waveform));
  vi.stubGlobal("fetch", request);
  const [id, setId] = createSignal(3);
  render(() => <RecordingPlayer recording={{ ...recording, id: id() }} waveform playable />);
  await vi.advanceTimersByTimeAsync(0);
  setId(4);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledOnce();
  expect(screen.queryByText(/Loading waveform|Retry|ffmpeg/)).toBeNull();
  await vi.advanceTimersByTimeAsync(60_001);
  setId(5);
  await vi.advanceTimersByTimeAsync(0);
  expect(screen.getByRole("slider")).toBeVisible();
});
