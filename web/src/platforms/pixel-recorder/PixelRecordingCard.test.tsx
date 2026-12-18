import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { expect, it, vi } from "vitest";
import { recordingPerson } from "@shared/recording-contacts";
import { editRecordingContacts, fetchRecordingTranscript, fetchTranscriptionStatus, requestTranscription } from "../../lib/api";
import PixelRecordingCard from "./PixelRecordingCard";

vi.mock("../../lib/api", async (original) => ({
  ...(await original<typeof import("../../lib/api")>()),
  fetchAuthStatus: vi.fn(async () => ({ authEnabled: false })),
  editRecordingContacts: vi.fn(),
  fetchRecordingTranscript: vi.fn(),
  fetchLevellingSuggestion: vi.fn().mockResolvedValue(true),
  fetchTranscriptionStatus: vi.fn(),
  requestTranscription: vi.fn(),
}));

function renderRecording(withGoogle: boolean, people: string | null = null) {
  const event = {
    id: 42, source: "pixel-recorder", type: "recording:pixel", title: "Pixel Recorder",
    timestamp: "2026-03-12T12:15:55Z", end_timestamp: "2026-03-12T12:16:07Z", duration_ms: 12000,
    source_id: null, source_account: null, content: null, latitude: null, longitude: null,
    location_name: null, people, tags: null, raw_data: "{}", imported_at: "2026-03-13",
    import_batch: null, conversation_id: null,
  };
  vi.mocked(fetchRecordingTranscript).mockResolvedValue({
    timeZone: "UTC",
    unavailable: null,
    levellingUnavailable: null,
    engines: ["elevenlabs/scribe_v3"],
    estimate: { credits: 4, keyterms: [], quote: "quote" },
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
      <PixelRecordingCard event={event} highlighted />
    </QueryClientProvider>
  ));
}

it("seeks Google passages and shows the cost before sending audio", async () => {
  const { container } = renderRecording(true);
  const audio = container.querySelector("audio");
  if (!audio) throw new Error("Missing player");
  expect(container.querySelector(".ring-ring .timeline-spine")).toBeTruthy();
  expect(container.querySelector(".source-icon svg")).toBeTruthy();
  expect(screen.getByText("Pixel Recorder")).toHaveClass("source-label");
  expect(screen.getByText("12s")).toBeVisible();
  expect(audio.preload).toBe("none");
  const play = screen.getByRole("button", { name: "Play recording, 0:12 long" });
  audio.play = vi.fn().mockResolvedValue(undefined);
  const timestamp = await screen.findByText("0:06");
  timestamp.focus();
  fireEvent.click(timestamp);
  expect(timestamp).toHaveFocus();
  expect(play).not.toBeInTheDocument();
  expect(container.querySelectorAll("audio")).toHaveLength(1);
  expect(audio).not.toHaveClass("hidden");
  expect(audio.getAttribute("src")).toBe("/api/call-recordings/42/audio");
  expect(audio.currentTime).toBe(6);
  expect(audio.play).toHaveBeenCalled();
  fireEvent.error(audio);
  expect(screen.getByText("Try again")).toBeVisible();
  const replay = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  try {
    fireEvent.click(timestamp);
    const replacement = container.querySelector("audio");
    expect(replacement).not.toBe(audio);
    expect(replacement?.currentTime).toBe(6);
    expect(replay).toHaveBeenCalledOnce();
    expect(timestamp).toHaveFocus();
  } finally {
    replay.mockRestore();
  }
  expect(container.textContent).not.toMatch(/speaker|call/i);
  fireEvent.click(screen.getByText("Regenerate…"));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("ElevenLabs Scribe");
  expect(dialog.textContent).toContain("4 credits");
  expect(within(dialog).queryByLabelText("Speaker limit")).toBeNull();
  expect(dialog.textContent).toContain("separate speakers automatically");
  expect(requestTranscription).not.toHaveBeenCalled();
});

it("offers a first transcription only after confirming the quote when Google returned no words", async () => {
  const { container } = renderRecording(false);
  const transcribe = await screen.findByRole("button", { name: /Transcribe.*4 credits/ });
  expect(container.textContent).not.toMatch(/Google Recorder|Regenerate/);
  const audio = container.querySelector("audio");
  if (!audio) throw new Error("Missing player");
  audio.play = vi.fn().mockResolvedValue(undefined);
  fireEvent.click(screen.getByRole("button", { name: "Play recording, 0:12 long" }));
  expect(audio.play).toHaveBeenCalledOnce();
  expect(audio).not.toHaveClass("hidden");
  fireEvent.click(transcribe);
  expect(audio.getAttribute("src")).toBe("/api/call-recordings/42/audio");
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("Transcribe this recording?");
  expect(await within(dialog).findByText(/Levelling may help/)).toBeTruthy();
  expect(dialog.textContent).toContain("4 credits");
  expect(within(dialog).queryByLabelText("Speaker limit")).toBeNull();
  expect(requestTranscription).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Transcribe" }));
  await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(42, "quote", [], false, "original", "elevenlabs/scribe_v3", null));
});

it("removes only the chosen participant and keeps both links on a failed save", async () => {
  vi.mocked(editRecordingContacts).mockRejectedValueOnce(new Error("Please retry"));
  renderRecording(true, JSON.stringify([recordingPerson(7), recordingPerson(9)]));
  expect(screen.getByRole("button", { name: "Add participant" })).toBeVisible();
  const [first] = screen.getAllByRole("button", { name: /Unlink/ });
  if (!first) throw new Error("Missing participant");
  fireEvent.click(first);
  expect(await screen.findByRole("alert")).toHaveTextContent("Please retry");
  expect(editRecordingContacts).toHaveBeenCalledWith(42, { previous: [7, 9], contacts: [9] });
  expect(screen.getAllByRole("button", { name: /Unlink/ })).toHaveLength(2);
});
