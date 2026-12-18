import type { RecordingSummary, RecordingsPage } from "@shared/recordings";
import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { Suspense } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { editRecordingContacts, editTranscript, fetchCallWaveform, fetchRecordings, fetchRecordingTranscript, type RecordingTranscript, scribeVocabulary } from "../lib/api";
import { queryKeys } from "../lib/queries";
import RecordingsView from "./RecordingsView";

vi.mock("../lib/api", async original => ({
  ...(await original<typeof import("../lib/api")>()),
  editRecordingContacts: vi.fn(async () => ({})),
  editTranscript: vi.fn(),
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

const transcript: RecordingTranscript = {
  timeZone: "Pacific/Auckland", unavailable: null, levellingUnavailable: null, engines: [],
  estimate: { credits: 0, keyterms: [], quote: "" }, possiblyCharged: false,
  newVersion: null, previous: null, parties: null,
  run: {
    id: 1, status: "done", engine: "elevenlabs/scribe_v3", preparation: "original", requestedAt: call.timestamp,
    finishedAt: call.timestamp, creditsEstimate: 0, error: null, canRetry: false, words: null, olderInputs: null,
    speakers: [], revision: "original",
    turns: Array.from({ length: 10 }, (_, i) => ({
      speaker: "Robin", speakerId: "a", start: 0.5 + i * 5, time: "01:00", text: `Turn ${i + 1}`,
    })),
  },
};

function mount(path = "/recordings", component = RecordingsView) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const history = createMemoryHistory();
  history.set({ value: path, replace: true });
  render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter history={history}><Route path="/recordings" component={component} /></MemoryRouter>
    </QueryClientProvider>
  ));
  return { history, client };
}

afterEach(() => {
  vi.mocked(fetchRecordings).mockReset();
  vi.mocked(fetchRecordingTranscript).mockReset();
  vi.clearAllMocks();
});

it("seeks without playing, follows fractional turn starts and keeps speaker editing available", async () => {
  vi.mocked(fetchRecordings).mockResolvedValueOnce({ recordings: [call], nextCursor: null });
  vi.mocked(fetchRecordingTranscript).mockResolvedValueOnce(transcript);
  vi.mocked(fetchCallWaveform).mockResolvedValueOnce({
    durationMs: 60500, peaks: [0.5, 0.3], markers: [{ kind: "keypad", startMs: 40500, endMs: 41000 }],
  });
  mount("/recordings?id=7");
  const list = await screen.findByRole("list", { name: "Transcript" });
  const slider = await screen.findByRole("slider");
  const audio = screen.getByLabelText<HTMLAudioElement>("Recording playback");
  audio.play = vi.fn().mockResolvedValue(undefined);
  const clock = screen.getByLabelText("Recording time");
  const current = () => list.querySelector('[aria-current="true"]');
  expect(current()).toBeNull();
  expect(clock).toHaveTextContent("01:00:00");
  expect(clock).toHaveAttribute("title", transcript.timeZone);
  expect(list.children).toHaveLength(6);
  expect(list).toHaveAttribute("tabindex", "0");
  slider.focus();
  fireEvent.input(slider, { target: { value: "40400" } });
  expect(slider).toHaveFocus();
  expect(list.children).toHaveLength(10);
  expect(current()).toHaveTextContent("Turn 8");
  expect(clock).toHaveTextContent("01:00:40");
  expect(clock).toHaveAttribute("datetime", "01:00:40");
  fireEvent.click(screen.getByRole("button", { name: /Jump to Keypad/ }));
  expect(current()).toHaveTextContent("Turn 9");
  expect(audio.currentTime).toBe(40.5);
  expect(audio.play).not.toHaveBeenCalled();

  const stamp = screen.getByRole("button", { name: "0:15" });
  expect(stamp).toHaveAttribute("title", "01:00:15");
  stamp.focus();
  fireEvent.click(stamp);
  expect(stamp).toHaveFocus();
  expect(audio.currentTime).toBe(15.5);
  expect(audio.play).toHaveBeenCalledOnce();
  expect(current()).toHaveTextContent("Turn 4");
  fireEvent.click(screen.getByRole("button", { name: "Change speaker at 0:15, Robin" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("Turn 4");
});

it("keeps the player and transcript usable when the browser cannot format the recording zone", async () => {
  vi.mocked(fetchRecordings).mockResolvedValueOnce({ recordings: [call], nextCursor: null });
  vi.mocked(fetchRecordingTranscript).mockResolvedValueOnce({ ...transcript, timeZone: "Invalid/Zone" });
  mount("/recordings?id=7");
  await screen.findByText("Recording time unavailable");
  const audio = screen.getByLabelText<HTMLAudioElement>("Recording playback");
  audio.play = vi.fn().mockResolvedValue(undefined);
  const stamp = screen.getByRole("button", { name: "0:15" });
  expect(stamp).not.toHaveAttribute("title");
  fireEvent.click(stamp);
  expect(audio.currentTime).toBe(15.5);
  expect(audio.play).toHaveBeenCalledOnce();
  expect(stamp.closest("li")).toHaveAttribute("aria-current", "true");
});

it("preselects only the highlighted occurrence, previews checked matches and preserves playback through undo", async () => {
  const run = transcript.run!;
  const turns = run.turns!.map((turn, i) => ({ ...turn, text: i === 1 ? "Merry and Merry arrived." : i === 9 ? "Merry Christmas!" : turn.text }));
  const original = { ...transcript, run: { ...run, turns } };
  const edited = { ...transcript, run: { ...run, revision: "edited", correctionCount: 1,
    turns: turns.map((turn, i) => i === 1 ? { ...turn, text: "Mary and Mary arrived." } : turn) } };
  vi.mocked(fetchRecordings).mockResolvedValue({ recordings: [call], nextCursor: null });
  vi.mocked(fetchRecordingTranscript).mockResolvedValueOnce(original);
  vi.mocked(editTranscript).mockResolvedValueOnce(edited).mockResolvedValueOnce(original);
  const { client } = mount("/recordings?id=7");
  const next = queryKeys.recordingTranscript(9);
  const finished = queryKeys.recordingTranscript(10);
  client.setQueryData(next, { run: null });
  client.setQueryData(finished, transcript);
  const list = await screen.findByRole("list", { name: "Transcript" });
  const audio = screen.getByLabelText<HTMLAudioElement>("Recording playback");
  audio.currentTime = 6;
  fireEvent.timeUpdate(audio);
  const node = screen.getByText("Merry and Merry arrived.").firstChild!;
  const selection = document.getSelection()!;
  function select(end: number) {
    selection.setBaseAndExtent(node, 10, node, end);
    document.dispatchEvent(new Event("selectionchange"));
  }
  select(13);
  expect(screen.queryByRole("button", { name: "Correct" })).toBeNull();
  select(16);
  expect(selection.toString()).toBe("Merry ");
  fireEvent.click(screen.getByRole("button", { name: "Correct" }));
  const dialog = await screen.findByRole("dialog", { name: "Correct transcript" });
  expect(screen.getByLabelText("Selected text")).toHaveValue("Merry");
  expect(dialog).toHaveTextContent("3 matches in this call");
  expect(dialog).toHaveTextContent("This version only · 0 credits");
  const checks = screen.getAllByRole<HTMLInputElement>("checkbox");
  expect(checks.map(c => c.checked)).toEqual([false, true, false]);
  expect(screen.getByRole("button", { name: "Replace 1 match" })).toBeDisabled();
  fireEvent.input(screen.getByLabelText("Replace with"), { target: { value: " Mary " } });
  expect([...dialog.querySelectorAll("mark")].map(mark => mark.textContent)).toEqual(["Merry", "Mary", "Merry"]);
  fireEvent.click(checks[0]);
  fireEvent.click(screen.getByRole("button", { name: "Replace 2 matches" }));
  const undo = await screen.findByRole("button", { name: "Undo correction" });
  expect(editTranscript).toHaveBeenCalledWith(call.id, { runId: 1, revision: "original", correction: { find: "Merry", replace: "Mary", matches: [0, 1] } });
  expect(list.querySelector('[aria-current="true"]')).toHaveTextContent("Mary and Mary arrived.");
  expect(client.getQueryState(next)?.isInvalidated).toBe(true);
  client.setQueryData(next, { run: null, correctedTerms: ["Mary"] });
  fireEvent.click(undo);
  await screen.findByText("Merry and Merry arrived.");
  expect(client.getQueryState(next)?.isInvalidated).toBe(true);
  expect(client.getQueryState(finished)?.isInvalidated).toBe(false);
  expect(fetchRecordingTranscript).toHaveBeenCalledOnce();
  expect(editTranscript).toHaveBeenLastCalledWith(call.id, { runId: 1, revision: "edited", correction: { undo: true } });
  expect(screen.queryByRole("button", { name: "Undo correction" })).toBeNull();
  expect(screen.getByLabelText("Recording playback")).toBe(audio);
  expect(audio.currentTime).toBe(6);
});

it("allows typed corrections without text selection and reports stale edits without losing the draft", async () => {
  vi.mocked(fetchRecordings).mockResolvedValue({ recordings: [call], nextCursor: null });
  vi.mocked(fetchRecordingTranscript).mockResolvedValueOnce(transcript)
    .mockResolvedValueOnce({ ...transcript, run: { ...transcript.run!, revision: "newer" } });
  vi.mocked(editTranscript).mockRejectedValueOnce(new Error("The transcript has changed."));
  mount("/recordings?id=7");
  fireEvent.click(await screen.findByRole("button", { name: "Correct transcript" }));
  fireEvent.input(screen.getByLabelText("Find"), { target: { value: "Turn" } });
  fireEvent.click(screen.getByRole("button", { name: "Select all" }));
  fireEvent.input(screen.getByLabelText("Replace with"), { target: { value: "Turn" } });
  expect(screen.getByRole("button", { name: "Replace 10 matches" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Select none" }));
  fireEvent.input(screen.getByLabelText("Replace with"), { target: { value: "Line" } });
  expect(screen.getByRole("button", { name: "Replace 0 matches" })).toBeDisabled();
  fireEvent.click(screen.getAllByRole("checkbox")[6]);
  fireEvent.click(screen.getByRole("button", { name: "Replace 1 match" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The transcript has changed.");
  expect(screen.getByLabelText("Replace with")).toHaveValue("Line");
  expect(editTranscript).toHaveBeenCalledWith(call.id, { runId: 1, revision: "original", correction: { find: "Turn", replace: "Line", matches: [6] } });
});

it("resumes following on same-turn seeks and distinguishes manual scrolls from its own", async () => {
  vi.mocked(fetchRecordings).mockResolvedValueOnce({ recordings: [call], nextCursor: null });
  vi.mocked(fetchRecordingTranscript).mockResolvedValueOnce(transcript);
  mount("/recordings?id=7");
  fireEvent.click(await screen.findByRole("button", { name: "Show all 10 turns" }));
  const list = screen.getByRole("list", { name: "Transcript" });
  const audio = screen.getByLabelText<HTMLAudioElement>("Recording playback");
  Object.defineProperty(list, "clientHeight", { value: 100 });
  let contentHeight = 525;
  Object.defineProperty(list, "scrollHeight", { get: () => contentHeight });
  Array.from(list.children).forEach((row, i) => Object.defineProperties(row, {
    offsetTop: { value: i * 50 }, offsetHeight: { value: 50 },
  }));
  list.scrollTop = 100;
  fireEvent.scroll(list);
  audio.currentTime = 48;
  fireEvent.timeUpdate(audio);
  expect(list.querySelector('[aria-current="true"]')).toHaveTextContent("Turn 10");
  expect(list.scrollTop).toBe(100);
  fireEvent.seeking(audio);
  const followed = list.scrollTop;
  expect(followed).toBeGreaterThanOrEqual(400);
  fireEvent.scroll(list);
  contentHeight = 450;
  list.scrollTop = contentHeight - list.clientHeight;
  fireEvent.scroll(list);
  audio.currentTime = 0;
  fireEvent.timeUpdate(audio);
  expect(list.querySelector('[aria-current="true"]')).toBeNull();
  expect(list.scrollTop).toBe(0);

  // A seek to an already visible turn still resumes following at the reader's position.
  contentHeight = 525;
  list.scrollTop = 100;
  fireEvent.scroll(list);
  audio.currentTime = 12;
  fireEvent.seeking(audio);
  list.scrollTop = 0;
  audio.currentTime = 48;
  fireEvent.timeUpdate(audio);
  fireEvent.scroll(list);
  expect(list.scrollTop).toBe(0);
  fireEvent.seeking(audio);
  expect(list.scrollTop).toBe(followed);
  fireEvent.click(screen.getByRole("button", { name: "Show less" }));
  expect(list.children).toHaveLength(6);
  fireEvent.seeking(audio);
  expect(list.children).toHaveLength(10);
});

it("resets the playhead on opening Pixel Recorder and follows native playback without a waveform", async () => {
  vi.mocked(fetchRecordings).mockResolvedValueOnce({ recordings: [call, pixel], nextCursor: null });
  vi.mocked(fetchRecordingTranscript).mockResolvedValueOnce(transcript).mockResolvedValueOnce({ ...transcript, timeZone: "UTC" });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /Robin.*No transcript/ }));
  fireEvent.input(await screen.findByRole("slider"), { target: { value: "37000" } });
  expect(await screen.findByLabelText("Recording time")).toHaveTextContent("01:00:37");
  fireEvent.click(screen.getByRole("button", { name: /The garden.*Transcribed/ }));
  const clock = await screen.findByLabelText("Recording time");
  expect(clock).toHaveTextContent("12:00:00");
  expect(screen.queryByRole("slider")).toBeNull();
  const list = screen.getByRole("list", { name: "Transcript" });
  expect(list.children).toHaveLength(6);
  const audio = screen.getByLabelText<HTMLAudioElement>("Recording playback");
  audio.currentTime = 42;
  fireEvent.timeUpdate(audio);
  expect(clock).toHaveTextContent("12:00:42");
  expect(list.querySelector('[aria-current="true"]')).toHaveTextContent("Turn 9");
  expect(screen.queryByRole("button", { name: /^Change speaker/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Correct transcript" })).toBeNull();
});

it("opens a linked recording and replaces its player when the id changes", async () => {
  const pending = Promise.withResolvers<RecordingsPage>();
  vi.mocked(fetchRecordings).mockResolvedValueOnce({ recordings: [call], nextCursor: null })
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ recordings: [call, pixel], nextCursor: null });
  const { history } = mount("/recordings?id=7", () => <Suspense fallback="Route fallback"><RecordingsView /></Suspense>);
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
  const { history } = mount("/recordings?id=");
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
  vi.mocked(fetchRecordingTranscript).mockResolvedValue({ ...transcript, run: null });
  const { client } = mount();
  const next = queryKeys.recordingTranscript(9);
  client.setQueryData(next, { run: null });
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
  expect(client.getQueryState(next)?.isInvalidated).toBe(true);
  expect(fetchRecordingTranscript).toHaveBeenCalledTimes(2);
  client.setQueryData(next, { run: null });
  expect(screen.queryByText("Robin")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Unlink Morgan" }));
  await screen.findByRole("link", { name: "View contact" });
  expect(editRecordingContacts).toHaveBeenLastCalledWith(7, { previous: [8], contacts: [] });
  expect(client.getQueryState(next)?.isInvalidated).toBe(true);
  expect(fetchRecordingTranscript).toHaveBeenCalledTimes(3);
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
