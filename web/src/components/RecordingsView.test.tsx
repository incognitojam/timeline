import type { RecordingSummary } from "@shared/recordings";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { afterEach, expect, it, vi } from "vitest";
import { fetchRecordings, fetchRecordingTranscript } from "../lib/api";
import RecordingsView from "./RecordingsView";

vi.mock("../lib/api", async original => ({
  ...(await original<typeof import("../lib/api")>()),
  editRecordingContacts: vi.fn(async () => ({})),
  fetchRecordings: vi.fn(),
  fetchRecordingTranscript: vi.fn(async () => null),
}));

const call: RecordingSummary = {
  id: 7, title: "Phone", source: "call-recordings", app: "phone", timestamp: "2026-01-01T12:00:00Z",
  contacts: [{ id: 4, name: "Robin" }], people: '["contact:4:recording"]', duration_ms: 60500,
  transcribing: false, playable: true, unplayable: null, transcribed: false,
};
const pixel: RecordingSummary = { ...call, id: 8, source: "pixel-recorder", title: "The garden", people: null, contacts: [], transcribed: true };

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(() => <QueryClientProvider client={client}><RecordingsView /></QueryClientProvider>);
}

afterEach(() => vi.clearAllMocks());

it("keeps playback and the current position when contacts, transcript status and row order change", async () => {
  vi.mocked(fetchRecordings).mockResolvedValueOnce({ recordings: [call], nextCursor: null })
    .mockResolvedValueOnce({ recordings: [pixel, { ...call, people: null, contacts: [], transcribed: true }], nextCursor: null });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Robin.*No transcript/ }));
  const audio = document.querySelector("audio");
  if (!audio) throw new Error("Missing player");
  audio.currentTime = 12;
  fireEvent.click(screen.getByRole("button", { name: "Unlink Robin" }));
  await screen.findByRole("button", { name: /Phone.*Transcribed/ });
  expect(document.querySelector("audio")).toBe(audio);
  expect(audio.currentTime).toBe(12);
  expect(screen.queryByText("Unlink")).toBeNull();
});

it("loads transcripts and players only for the expanded recording and pages across a shared day", async () => {
  vi.mocked(fetchRecordings).mockResolvedValueOnce({ recordings: [call], nextCursor: "after" })
    .mockResolvedValueOnce({ recordings: [pixel], nextCursor: null });
  mount();
  const first = await screen.findByRole("button", { name: /Robin.*No transcript/ });
  expect(fetchRecordingTranscript).not.toHaveBeenCalled();
  expect(document.querySelector("audio")).toBeNull();
  fireEvent.click(first);
  await waitFor(() => expect(fetchRecordingTranscript).toHaveBeenCalledWith(7, expect.anything()));
  expect(document.querySelector("audio")?.getAttribute("src")).toBe("/api/call-recordings/7/audio");
  fireEvent.click(screen.getByText("Load more"));
  fireEvent.click(await screen.findByRole("button", { name: /The garden.*Transcribed/ }));
  expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(1);
  expect(document.querySelectorAll("audio")).toHaveLength(1);
  expect(document.querySelector("audio")?.getAttribute("src")).toBe("/api/call-recordings/8/audio");
  expect(first.getAttribute("aria-expanded")).toBe("false");
});

it("starts at the first page when filtering by source, transcript and name", async () => {
  vi.mocked(fetchRecordings).mockImplementation(async filters => ({
    recordings: filters.q ? [] : [pixel], nextCursor: filters.q ? null : "after",
  }));
  mount();
  await screen.findByText("The garden");
  fireEvent.change(screen.getByLabelText("Recording source"), { target: { value: "pixel-recorder" } });
  fireEvent.change(screen.getByLabelText("Transcript status"), { target: { value: "transcribed" } });
  fireEvent.input(screen.getByRole("searchbox"), { target: { value: "  flower  " } });
  await screen.findByText("No recordings match these filters.");
  expect(fetchRecordings).toHaveBeenLastCalledWith({ source: "pixel-recorder", status: "transcribed", q: "flower" }, undefined, expect.anything());
  expect(screen.queryByText("Load more")).toBeNull();
});
