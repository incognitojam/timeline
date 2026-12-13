import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { expect, it, vi } from "vitest";
import { fetchRecordingTranscript, fetchTranscriptionStatus, requestTranscription } from "../../lib/api";
import PixelRecordingCard from "./PixelRecordingCard";

vi.mock("../../lib/api", async (original) => ({
  ...(await original<typeof import("../../lib/api")>()),
  fetchRecordingTranscript: vi.fn(),
  fetchLevellingSuggestion: vi.fn().mockResolvedValue(true),
  fetchTranscriptionStatus: vi.fn(),
  requestTranscription: vi.fn(),
}));

function renderRecording(withGoogle: boolean) {
  const event = { id: 42, timestamp: "2026-03-12T12:15:55Z", duration_ms: 12000 };
  vi.mocked(fetchRecordingTranscript).mockResolvedValue({
    unavailable: null,
    levellingUnavailable: null,
    engines: ["elevenlabs/scribe_v3"],
    estimate: { credits: 4, withKeyterms: false, quote: "quote" },
    possiblyCharged: false,
    previous: null,
    newVersion: null,
    parties: null,
    run: withGoogle ? {
      id: 1,
      status: "done",
      engine: "Google Recorder",
      words: 2,
      olderInputs: null,
      preparation: "original",
      requestedAt: event.timestamp,
      finishedAt: event.timestamp,
      creditsEstimate: 0,
      error: null,
      canRetry: false,
      turns: [{ speakerId: null, speaker: "", start: 6, time: "12:16:01", text: "Plant rosemary." }],
      speakers: [],
    } : null,
  });
  vi.mocked(fetchTranscriptionStatus).mockResolvedValue({
    key: { name: "ELEVENLABS_API_KEY", label: "Key", source: "store", updatedAt: null, origin: null },
    balance: null,
    balanceError: null,
  });
  return render(() => (
    <QueryClientProvider client={new QueryClient()}>
      <PixelRecordingCard event={event} />
    </QueryClientProvider>
  ));
}

it("seeks Google passages and shows the cost before sending audio", async () => {
  const { container } = renderRecording(true);
  const audio = container.querySelector("audio");
  if (!audio) throw new Error("Missing player");
  audio.play = vi.fn().mockResolvedValue(undefined);
  fireEvent.click(await screen.findByText("0:06"));
  expect(audio.getAttribute("src")).toBe("/api/call-recordings/42/audio");
  expect(audio.currentTime).toBe(6);
  expect(audio.play).toHaveBeenCalled();
  expect(container.textContent).not.toMatch(/speaker|call/i);
  fireEvent.click(screen.getByText("Regenerate…"));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("ElevenLabs Scribe");
  expect(dialog.textContent).toContain("4 credits");
  expect(dialog.textContent).toContain("No contact names");
  expect(requestTranscription).not.toHaveBeenCalled();
});

it("offers a first transcription only after confirming the quote when Google returned no words", async () => {
  const { container } = renderRecording(false);
  fireEvent.click(await screen.findByRole("button", { name: /Transcribe.*4 credits/ }));
  expect(container.querySelector("audio")?.getAttribute("src")).toBe("/api/call-recordings/42/audio");
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("Transcribe this recording?");
  expect(await within(dialog).findByText(/Levelling may help/)).toBeTruthy();
  expect(dialog.textContent).toContain("4 credits");
  expect(requestTranscription).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Transcribe" }));
  await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(42, "quote", false, "original", "elevenlabs/scribe_v3"));
});
