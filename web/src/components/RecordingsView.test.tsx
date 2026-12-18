import type { RecordingSummary, RecordingsPage } from "@shared/recordings";
import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { Suspense } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { editRecordingContacts, fetchCallWaveform, fetchRecordings, fetchRecordingTranscript, scribeVocabulary } from "../lib/api";
import RecordingsView from "./RecordingsView";

vi.mock("../lib/api", async original => ({
  ...(await original<typeof import("../lib/api")>()),
  editRecordingContacts: vi.fn(async () => ({})),
  scribeVocabulary: vi.fn(),
  fetchContacts: vi.fn(async () => [{ id: 4, display_name: "Robin" }, { id: 8, display_name: "Morgan" }, { id: 9, display_name: "Self", is_self: 1 }]),
  fetchRecordings: vi.fn(),
  fetchCallWaveform: vi.fn(async () => ({ durationMs: 60500, peaks: [0.5, 0.3], markers: [] })),
  fetchRecordingTranscript: vi.fn(async () => null),
}));

const call: RecordingSummary = {
  id: 7, title: "Phone", source: "call-recordings", app: "phone", timestamp: "2026-01-01T12:00:00Z",
  contacts: [{ id: 4, name: "Robin" }], people: '["contact:4:recording"]', duration_ms: 60500,
  transcribing: false, playable: true, unplayable: null, transcribed: false,
};
const pixel: RecordingSummary = { ...call, id: 8, source: "pixel-recorder", title: "The garden", people: null, contacts: [], transcribed: true };

function mount(path = "/recordings", component = RecordingsView) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const history = createMemoryHistory();
  history.set({ value: path, replace: true });
  render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter history={history}><Route path="/recordings" component={component} /></MemoryRouter>
    </QueryClientProvider>
  ));
  return history;
}

afterEach(() => {
  vi.mocked(fetchRecordings).mockReset();
  vi.clearAllMocks();
});

it("opens a linked recording and replaces its player when the id changes", async () => {
  const pending = Promise.withResolvers<RecordingsPage>();
  vi.mocked(fetchRecordings).mockResolvedValueOnce({ recordings: [call], nextCursor: null })
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ recordings: [call, pixel], nextCursor: null });
  const history = mount("/recordings?id=7", () => <Suspense fallback="Route fallback"><RecordingsView /></Suspense>);
  expect(await screen.findByRole("button", { name: /Robin.*No transcript/ })).toHaveAttribute("aria-expanded", "true");
  expect(fetchRecordings).toHaveBeenCalledWith({ id: "7" }, undefined, expect.anything());
  expect(screen.getByRole("heading", { level: 2 })).toBeTruthy();
  expect(screen.getByLabelText("Recording playback")).toHaveAttribute("src", "/api/call-recordings/7/audio");
  expect(screen.queryByRole("searchbox")).toBeNull();

  history.set({ value: "/recordings?id=8" });
  await screen.findByText("Loading recordings…");
  expect(fetchRecordings).toHaveBeenLastCalledWith({ id: "8" }, undefined, expect.anything());
  expect(document.querySelector("audio")).toBeNull();
  expect(screen.queryByText("Robin")).toBeNull();
  pending.resolve({ recordings: [pixel], nextCursor: null });
  expect(await screen.findByLabelText("Recording playback")).toHaveAttribute("src", "/api/call-recordings/8/audio");
  expect(fetchCallWaveform).not.toHaveBeenCalledWith(8, expect.anything());

  fireEvent.click(screen.getByRole("button", { name: "All recordings" }));
  await screen.findByText("Robin");
  expect(history.get()).toBe("/recordings");
  expect(screen.getByRole("searchbox")).toBeTruthy();
  expect(document.querySelector("audio")).toBeNull();
});

it("never defaults to the library for malformed or missing recording ids", async () => {
  vi.mocked(fetchRecordings).mockResolvedValue({ recordings: [], nextCursor: null });
  const history = mount("/recordings?id=");
  await screen.findByText("Invalid recording link.");
  expect(fetchRecordings).not.toHaveBeenCalled();
  history.set({ value: "/recordings?id=404" });
  await screen.findByText("Recording not found.");
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(fetchRecordingTranscript).not.toHaveBeenCalled();
});

it("lets either of two matched contacts be chosen as the caller", async () => {
  const matched = { ...call, people: '["phone:first","phone:second"]', contacts: [...call.contacts, { id: 8, name: "Morgan" }] };
  vi.mocked(fetchRecordings).mockResolvedValueOnce({ recordings: [matched], nextCursor: null })
    .mockResolvedValueOnce({ recordings: [call], nextCursor: null });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Robin, Morgan.*No transcript/ }));
  fireEvent.click(screen.getByRole("button", { name: "Change" }));
  fireEvent.focus(await screen.findByRole("combobox", { name: "Search contacts" }));
  expect(await screen.findByRole("option", { name: "Morgan" })).toBeTruthy();
  fireEvent.click(screen.getByRole("option", { name: "Robin" }));
  await screen.findByRole("button", { name: "Unlink Robin" });
  expect(editRecordingContacts).toHaveBeenCalledWith(7, { previous: [], contacts: [4] });
});

it("changes a matched caller locally and restores the match on unlink", async () => {
  const matched = { ...call, people: '["phone:example"]' };
  const changed = { ...call, contacts: [{ id: 8, name: "Morgan" }], people: '["phone:example","contact:8:recording"]' };
  vi.mocked(fetchRecordings).mockResolvedValueOnce({ recordings: [matched], nextCursor: null })
    .mockResolvedValueOnce({ recordings: [changed], nextCursor: null })
    .mockResolvedValueOnce({ recordings: [matched], nextCursor: null });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Robin.*No transcript/ }));
  expect(screen.getByRole("link", { name: "View contact" })).toBeTruthy();
  expect(screen.queryByText("Link to contact")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Change" }));
  fireEvent.focus(await screen.findByRole("combobox", { name: "Search contacts" }));
  const other = await screen.findByRole("option", { name: /Morgan/ });
  expect(screen.queryByRole("option", { name: "Robin" })).toBeNull();
  fireEvent.click(other);
  await screen.findByRole("button", { name: /Morgan.*No transcript/ });
  expect(editRecordingContacts).toHaveBeenCalledWith(7, { previous: [], contacts: [8] });
  expect(screen.queryByText("Robin")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Unlink Morgan" }));
  await screen.findByRole("link", { name: "View contact" });
  expect(editRecordingContacts).toHaveBeenLastCalledWith(7, { previous: [8], contacts: [] });
});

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
  expect(fetchCallWaveform).not.toHaveBeenCalled();
  expect(document.querySelector("audio")).toBeNull();
  fireEvent.click(first);
  await waitFor(() => expect(fetchRecordingTranscript).toHaveBeenCalledWith(7, expect.anything()));
  expect(document.querySelector("audio")?.getAttribute("src")).toBe("/api/call-recordings/7/audio");
  await screen.findByRole("slider", { name: "Seek recording" });
  expect(fetchCallWaveform).toHaveBeenCalledWith(7, expect.anything());
  fireEvent.click(screen.getByText("Load more"));
  fireEvent.click(await screen.findByRole("button", { name: /The garden.*Transcribed/ }));
  expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(1);
  expect(document.querySelectorAll("audio")).toHaveLength(1);
  expect(document.querySelector("audio")?.getAttribute("src")).toBe("/api/call-recordings/8/audio");
  expect(first.getAttribute("aria-expanded")).toBe("false");
  expect(fetchCallWaveform).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("slider")).toBeNull();
  expect(screen.queryByText(/waveform/i)).toBeNull();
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

it("creates a list without a recording, links a contact, removes the link and confirms deletion inline", async () => {
  const fields = { title: "Garden", terms: ["Alex"], contactId: 8 };
  const list = { ...fields, id: 1, revision: 1, contact: { id: 8, name: "Morgan" }, suggested: false };
  vi.mocked(fetchRecordings).mockResolvedValue({ recordings: [], nextCursor: null });
  vi.mocked(scribeVocabulary)
    .mockResolvedValueOnce({ contacts: [], lists: [] })
    .mockResolvedValueOnce({ contacts: [], lists: [list] })
    .mockResolvedValueOnce({ contacts: [], lists: [{ ...fields, id: 1, revision: 2, contactId: null, suggested: false }] })
    .mockResolvedValueOnce({ contacts: [], lists: [] });
  mount();
  fireEvent.click(await screen.findByText("Vocabulary lists"));
  await screen.findByText(/Create a list for a recurring/);
  fireEvent.click(screen.getByText("+ New list"));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.input(screen.getByLabelText("List name"), { target: { value: fields.title } });
  fireEvent.input(screen.getByLabelText("Terms, one per line"), { target: { value: "Alex" } });
  fireEvent.focus(await screen.findByLabelText("Suggest for"));
  const morgan = await screen.findByRole("option", { name: "Morgan" });
  expect(screen.queryByRole("option", { name: "Self" })).toBeNull();
  fireEvent.click(morgan);
  fireEvent.click(screen.getByText("Save list"));
  await screen.findByText("Suggested for Morgan");
  expect(scribeVocabulary).toHaveBeenLastCalledWith(undefined, expect.anything(), { action: "create", ...fields });
  fireEvent.click(screen.getByText("Edit"));
  fireEvent.click(screen.getByText("Remove contact"));
  fireEvent.click(screen.getByText("Save list"));
  await screen.findByText("Garden");
  expect(scribeVocabulary).toHaveBeenLastCalledWith(undefined, expect.anything(), {
    action: "update", id: 1, revision: 1, ...fields, contactId: null,
  });
  expect(screen.queryByText("Suggested for Morgan")).toBeNull();
  fireEvent.click(screen.getByText("Edit"));
  fireEvent.click(screen.getByText("Delete"));
  fireEvent.click(screen.getByText("Delete list"));
  await screen.findByText(/Create a list for a recurring/);
  expect(scribeVocabulary).toHaveBeenLastCalledWith(undefined, expect.anything(), { action: "delete", id: 1, revision: 2 });
});
