import type { CallWaveform } from "@shared/call-waveform";
import { fireEvent, render, screen } from "@solidjs/testing-library";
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("opens without playback and keeps native, marker, transcript and waveform seeks in sync", async () => {
  const request = vi.fn(async () => Response.json(waveform));
  vi.stubGlobal("fetch", request);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  let transcriptSeek: ((seconds: number) => void) | undefined;
  render(() => <RecordingPlayer recording={recording} waveform="on-demand" playable onSeekReady={fn => { transcriptSeek = fn; }} />);
  const audio = screen.getByLabelText<HTMLAudioElement>("Recording playback");
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Waveform"));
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
  fireEvent.click(screen.getByText("Hide waveform"));
  fireEvent.play(audio);
  expect(screen.queryByRole("slider")).toBeNull();
  fireEvent.click(screen.getByText("Waveform"));
  expect(await screen.findByRole("slider")).toHaveValue("61000");
  expect(request).toHaveBeenCalledTimes(1);
});

it("opens on play and leaves playback intact if a busy analysis needs a retry", async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "Busy" }, { status: 503, headers: { "Retry-After": "2" } }))
    .mockResolvedValueOnce(Response.json({ ...waveform, peaks: [0, 0], markers: [] }));
  vi.stubGlobal("fetch", request);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  render(() => <RecordingPlayer recording={recording} waveform="on-demand" playable />);
  fireEvent.click(screen.getByRole("button", { name: /Play recording/ }));
  const audio = screen.getByLabelText<HTMLAudioElement>("Recording playback");
  audio.currentTime = 24;
  fireEvent.timeUpdate(audio);
  await screen.findByText(/Busy/);
  fireEvent.click(screen.getByText("Retry"));
  expect(await screen.findByRole("slider")).toHaveValue("24000");
  expect(screen.getByLabelText("Recording playback")).toBe(audio);
  expect(screen.queryByText("Keypad tones")).toBeNull();
});

it("cancels an open analysis on recording change and stops on permanent errors", async () => {
  const [id, setId] = createSignal(3);
  const request = vi.fn()
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValueOnce(Response.json({ error: "No local recording available" }, { status: 404 }));
  vi.stubGlobal("fetch", request);
  render(() => <RecordingPlayer recording={{ ...recording, id: id() }} waveform="open" playable />);
  const firstSignal = request.mock.calls[0][1].signal;
  expect(firstSignal.aborted).toBe(false);
  setId(4);
  expect(firstSignal.aborted).toBe(true);
  expect(screen.getByLabelText("Recording playback")).toHaveAttribute("src", "/api/call-recordings/4/audio");
  await screen.findByText(/No local recording available/);
  expect(screen.queryByText("Retry")).toBeNull();
});

it("keeps playback quiet when analysis is unavailable until explicitly requested", async () => {
  const request = vi.fn(async () => Response.json({ error: "No local recording available" }, { status: 404 }));
  vi.stubGlobal("fetch", request);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  render(() => <RecordingPlayer recording={recording} waveform="on-demand" playable />);
  fireEvent.click(screen.getByRole("button", { name: /Play recording/ }));
  const show = await screen.findByText("Waveform");
  expect(screen.queryByText(/No local recording available/)).toBeNull();
  expect(request).toHaveBeenCalledOnce();
  fireEvent.click(show);
  await screen.findByText(/No local recording available/);
});
