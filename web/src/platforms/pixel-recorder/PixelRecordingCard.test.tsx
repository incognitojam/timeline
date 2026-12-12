import { fireEvent, render, screen } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { expect, it, vi } from "vitest";
import { fetchRecordingTranscript, fetchTranscriptionStatus, requestTranscription } from "../../lib/api";
import PixelRecordingCard from "./PixelRecordingCard";

vi.mock("../../lib/api", async (original) => ({
  ...(await original<typeof import("../../lib/api")>()),
  fetchRecordingTranscript: vi.fn(),
  fetchTranscriptionStatus: vi.fn(),
  requestTranscription: vi.fn(),
}));

it("seeks Google passages and shows the cost before sending audio", async () => {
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
    run: {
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
    },
  });
  vi.mocked(fetchTranscriptionStatus).mockResolvedValue({
    key: { name: "ELEVENLABS_API_KEY", label: "Key", source: "store", updatedAt: null, origin: null },
    balance: null,
    balanceError: null,
  });
  const { container } = render(() => (
    <QueryClientProvider client={new QueryClient()}>
      <PixelRecordingCard event={event} />
    </QueryClientProvider>
  ));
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
