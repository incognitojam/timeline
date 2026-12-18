import { fireEvent, render as renderRaw, screen, waitFor, within } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { createSignal, type JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chooseTranscript,
  estimateTranscription,
  scribeVocabulary,
  fetchLevellingSuggestion,
  fetchRecordingTranscript,
  fetchTranscriptComparison,
  fetchTranscriptionStatus,
  editTranscript,
  type RecordingTranscript,
  requestTranscription,
  type TranscriptComparison,
} from "../../lib/api";
import type { TimelineEvent } from "../../lib/types";
import { clearCache, populateCache } from "../../lib/identities";
import { queryKeys } from "../../lib/queries";
import RecordingTranscriptView from "./RecordingTranscript";
import CallRecordingCard from "./CallRecordingCard";

const authStatus = vi.hoisted(() => ({ authenticated: true, authEnabled: true }));
vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  fetchAuthStatus: vi.fn(async () => ({ ...authStatus })),
  fetchRecordingTranscript: vi.fn(),
  fetchCallWaveform: vi.fn(async () => ({ durationMs: 806400, peaks: [0.1, 0.5], markers: [] })),
  fetchLevellingSuggestion: vi.fn(),
  fetchTranscriptionStatus: vi.fn(),
  requestTranscription: vi.fn(),
  editTranscript: vi.fn(),
  fetchTranscriptComparison: vi.fn(),
  chooseTranscript: vi.fn(),
  estimateTranscription: vi.fn(),
  scribeVocabulary: vi.fn(),
}));

function render(ui: () => JSX.Element, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return renderRaw(() => <QueryClientProvider client={client}>{ui()}</QueryClientProvider>);
}

function transcript(overrides: Partial<RecordingTranscript> = {}): RecordingTranscript {
  return { timeZone: "UTC", unavailable: null, levellingUnavailable: null, engines: ["elevenlabs/scribe_v3", "elevenlabs/scribe_v2"], estimate: { credits: 58, keyterms: ["Alex"], quote: "quote-1" }, possiblyCharged: false, run: null, newVersion: null, previous: null, parties: null, ...overrides };
}

const DONE: NonNullable<RecordingTranscript["run"]> = {
  id: 1,
  speakerLimit: null,
  words: 13,
  olderInputs: null,
  preparation: "original",
  status: "done",
  engine: "elevenlabs/scribe_v3",
  requestedAt: "2026-12-07T10:00:00.000Z",
  finishedAt: "2026-12-07T10:01:00.000Z",
  creditsEstimate: 58,
  error: null,
  canRetry: false,
  turns: [
    { speakerId: "speaker_0", speaker: "Speaker 1", start: 0.2, time: "12:11", text: "Hi, it's Alex. Is now a good time?" },
    { speakerId: "speaker_1", speaker: "Speaker 2", start: 3.1, time: "12:11", text: "Yes, go ahead." },
  ],
  speakers: [
    { id: "speaker_0", label: "Speaker 1", name: null, turnCount: 1, samples: ["Hi, it's Alex. Is now a good time?"] },
    { id: "speaker_1", label: "Speaker 2", name: null, turnCount: 1, samples: ["Yes, go ahead."] },
  ],
};

const PARTIES = { self: "Alex Rivera", others: ["Linda Rivera"], allOthers: true };

/** DONE with `names` applied, as the server returns it after naming. */
function named(names: Record<string, string>): RecordingTranscript {
  const label = (id: string | null, fallback: string) => (id !== null && names[id]) || fallback;
  return transcript({
    parties: PARTIES,
    run: {
      ...DONE,
      turns: DONE.turns?.map((turn) => ({ ...turn, speaker: label(turn.speakerId, turn.speaker) })) ?? null,
      speakers: DONE.speakers?.map((speaker) => ({ ...speaker, name: names[speaker.id] ?? null })) ?? null,
    },
  });
}

function recordingEvent(overrides: Partial<TimelineEvent> = {}, record: Record<string, unknown> = {}): TimelineEvent {
  return {
    id: 1,
    source: "call-recordings",
    source_id: "phone_20260315-181753_07700900123.amr",
    source_account: "owner",
    type: "recording:unknown",
    timestamp: "2026-06-02T12:11:35.000Z",
    end_timestamp: "2026-06-02T12:14:05.000Z",
    duration_ms: 150_000,
    title: "+447700900123",
    content: null,
    latitude: null,
    longitude: null,
    location_name: null,
    people: JSON.stringify(["phone:+447700900123"]),
    tags: null,
    raw_data: JSON.stringify({
      file: "phone_20260315-181753_07700900123.amr",
      app: "phone",
      recorded_at: "20260315-181753",
      time_zone: "Europe/London",
      start_precision_s: 1,
      contact: "07700900123",
      number: "+447700900123",
      codec: "AMR-NB",
      playable: true,
      unplayable_reason: null,
      ...record,
    }),
    imported_at: "2026-06-02T14:00:00.000Z",
    import_batch: null,
    conversation_id: null,
    ...overrides,
  };
}

describe("CallRecordingCard", () => {
  afterEach(clearCache);

  it("shows the call, who it was with, and the app it was in", () => {
    populateCache({ "phone:+447700900123": { name: "John Doe", username: null, contactId: 7, avatarUrl: null, isSelf: false } });
    const { getByText, container } = render(() => <CallRecordingCard event={recordingEvent()} />);
    expect(container.textContent).toContain("Phone call • 2m");
    expect(getByText("John Doe", { selector: "a" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open recording →" })).toHaveAttribute("href", "/recordings?id=1");
    expect(screen.queryByText(/Change|Link to contact|Unlink|Transcript|Transcribe/)).toBeNull();
    expect(fetchRecordingTranscript).not.toHaveBeenCalled();
  });

  it("requires a real contact match and updates when the identity resolves", () => {
    const id = "phone:example";
    const identity = { name: "Robin", username: null, contactId: null, avatarUrl: null, isSelf: false };
    populateCache({ [id]: identity });
    const onPersonClick = vi.fn();
    render(() => <CallRecordingCard event={recordingEvent({ people: JSON.stringify([id]) })} onPersonClick={onPersonClick} />);
    fireEvent.click(screen.getByRole("button", { name: "Robin" }));
    expect(onPersonClick).toHaveBeenCalledWith(id, "call-recordings", expect.any(MouseEvent));
    populateCache({ [id]: { ...identity, contactId: 4 } });
    expect(screen.getByRole("link", { name: "Robin" })).toBeTruthy();
    expect(screen.queryByText(/Change|Link to contact|Unlink/)).toBeNull();
  });

  it("gives a recording under a minute in seconds", () => {
    const { container } = render(() => <CallRecordingCard event={recordingEvent({ duration_ms: 20_400 })} />);
    expect(container.textContent).toContain("Phone call • 20s");
  });

  it("names a recording placed by its call from the call's title, not its first person", () => {
    populateCache({ "phone:owner": { name: "Owner", username: null, contactId: 1, avatarUrl: null, isSelf: true } });
    const { getByText, queryByText } = render(() => (
      <CallRecordingCard
        event={recordingEvent(
          { type: "recording:unknown", title: "John Doe", people: JSON.stringify(["phone:owner", "phone:+447700900123"]) },
          { app: "facebook", contact: "08_53", number: null },
        )}
      />
    ));
    expect(getByText("John Doe", { selector: "p" })).toBeTruthy();
    expect(queryByText("Owner")).toBeNull();
    expect(queryByText("08_53")).toBeNull();
  });

  it("shows the call it recorded and opens that call's conversation", () => {
    const call = recordingEvent({ id: 2, source: "phone", type: "call:outgoing", duration_ms: 150_000, content: "2m 30s", raw_data: "{}" });
    const onOpenConversation = vi.fn();
    const { getByTitle } = render(() => (
      <CallRecordingCard event={recordingEvent()} linkedCalls={[call]} onOpenConversation={onOpenConversation} />
    ));
    const row = getByTitle("Open the conversation this call belongs to");
    expect(row.textContent).toBe("Phone • Outgoing call • 2m");
    fireEvent.click(row);
    expect(onOpenConversation).toHaveBeenCalledWith(call);
  });

  it("plays the stored playable copy, and says why when there is none", () => {
    const playable = render(() => <CallRecordingCard event={recordingEvent()} />);
    expect(playable.container.querySelector("audio")?.getAttribute("src")).toBe("/api/call-recordings/1/audio");
    playable.unmount();
    const amrOnly = render(() => (
      <CallRecordingCard event={recordingEvent({}, { playable: false, unplayable_reason: "afconvert is only available on macOS" })} />
    ));
    expect(amrOnly.container.querySelector("audio")).toBeNull();
    expect(amrOnly.getByRole("link", { name: "Open recording →" })).toHaveAttribute("href", "/recordings?id=1");
    expect(amrOnly.container.textContent).toContain("Can't be played in a browser: afconvert is only available on macOS");
  });

  it("shows the recording's length before play, then hands over to the controls it starts", () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      const { container, getByRole } = render(() => <CallRecordingCard event={recordingEvent({ duration_ms: 806_400 })} />);
      const audio = container.querySelector("audio");
      expect(audio?.getAttribute("preload")).toBe("none");
      expect(audio?.classList.contains("hidden")).toBe(true);
      const button = getByRole("button", { name: "Play recording, 13:26 long" });
      expect(button.textContent).toBe("0:00 / 13:26");
      fireEvent.click(button);
      expect(play.mock.contexts).toEqual([audio]);
      expect(focus.mock.contexts).toEqual([audio]);
      expect(audio?.classList.contains("hidden")).toBe(false);
      expect(container.querySelector('button[aria-label^="Play recording"]')).toBeNull();
    } finally {
      play.mockRestore();
      focus.mockRestore();
    }
  });

  it("shows whole seconds, as the controls do once playing", () => {
    for (const [ms, shown] of [[59_600, "0:59"], [3_599_600, "59:59"], [3_600_000, "1:00:00"]] as const) {
      const { getByRole, unmount } = render(() => <CallRecordingCard event={recordingEvent({ duration_ms: ms })} />);
      expect(getByRole("button", { name: /^Play recording/ }).textContent).toBe(`0:00 / ${shown}`);
      unmount();
    }
  });

  it("uses the controls alone when the recording's length is unknown", () => {
    const { container } = render(() => <CallRecordingCard event={recordingEvent({ duration_ms: null })} />);
    expect(container.querySelector("audio")?.classList.contains("hidden")).toBe(false);
    expect(container.querySelector('button[aria-label^="Play recording"]')).toBeNull();
  });

  it("says when the audio didn't load, and offers a new player that takes focus", () => {
    const { container, getByRole } = render(() => <CallRecordingCard event={recordingEvent()} />);
    const audio = container.querySelector("audio");
    if (!audio) throw new Error("no player");
    fireEvent.error(audio);
    expect(container.querySelector("audio")).toBeNull();
    expect(getByRole("status").textContent).toContain("The recording's audio didn't load.");
    // jsdom can't focus <audio controls>; browsers can.
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    fireEvent.click(getByRole("button", { name: "Try again" }));
    const again = container.querySelector("audio");
    expect(again).not.toBe(audio);
    expect(again?.getAttribute("src")).toBe("/api/call-recordings/1/audio");
    expect(focus.mock.contexts).toEqual([again]);
    focus.mockRestore();
  });

  it("asks for the password when the audio failed because the session lapsed", async () => {
    authStatus.authenticated = false;
    const authRequired = vi.fn();
    window.addEventListener("auth:required", authRequired);
    try {
      const { container } = render(() => <CallRecordingCard event={recordingEvent()} />);
      const audio = container.querySelector("audio");
      if (!audio) throw new Error("no player");
      fireEvent.error(audio);
      await vi.waitFor(() => expect(authRequired).toHaveBeenCalledOnce());
    } finally {
      window.removeEventListener("auth:required", authRequired);
      authStatus.authenticated = true;
    }
  });
});

function FullTranscript(props: { id?: number; durationMs?: number }) {
  return <RecordingTranscriptView eventId={props.id ?? 1} durationMs={props.durationMs ?? 150_000} playable />;
}

describe("RecordingTranscript", () => {
  beforeEach(() => {
    vi.mocked(fetchLevellingSuggestion).mockReset().mockResolvedValue(false);
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript());
    vi.mocked(fetchTranscriptionStatus).mockResolvedValue({
      key: { name: "ELEVENLABS_API_KEY", label: "Key", source: "store", updatedAt: "2026-12-01T00:00:00.000Z", origin: null },
      balance: { remaining: 88_000, limit: 100_000, resetsAt: null },
      balanceError: null,
    });
  });

  afterEach(() => {
    vi.mocked(requestTranscription).mockReset();
    vi.mocked(editTranscript).mockReset();
  });

  it("copies list terms once, keeping private labels and later edits out of the saved copy", async () => {
    const list = { id: 1, revision: 1, contactId: null, suggested: false, title: "Garden club", terms: ["Alex", "Cosmos"] };
    vi.mocked(scribeVocabulary).mockResolvedValueOnce({ lists: [], contacts: [] })
      .mockResolvedValue({ lists: [list], contacts: [] });
    vi.mocked(estimateTranscription).mockResolvedValue({ credits: 58, keyterms: list.terms, quote: "garden" });
    render(() => <FullTranscript />);
    fireEvent.click(await screen.findByRole("button", { name: /^Transcribe/ }));
    fireEvent.click(await screen.findByText("Vocabulary lists"));
    await screen.findByText(/Use Manage lists to create/);
    window.dispatchEvent(new Event("focus"));
    const add = await screen.findByText("Add terms");
    expect(screen.queryByText("+ New list")).toBeNull();
    expect(screen.queryByText("Edit")).toBeNull();
    expect(screen.getByRole("link", { name: /Manage lists/ })).toHaveAttribute("href", "/recordings?tab=vocabulary");
    fireEvent.click(add);
    const terms = await screen.findByRole("textbox");
    await waitFor(() => expect(terms).toHaveValue("Alex\nCosmos"));
    await waitFor(() => expect(estimateTranscription).toHaveBeenCalledWith(1, ["Alex", "Cosmos"], expect.anything()));
    fireEvent.input(terms, { target: { value: "Alex" } });
    expect(list.terms).toEqual(["Alex", "Cosmos"]);
    expect(vi.mocked(scribeVocabulary).mock.calls.every(([, , change]) => !change)).toBe(true);
  });

  it("leaves terms alone if a suggested participant is unlinked while choosing a list", async () => {
    const contact = { id: 8, name: "Morgan" };
    const list = { id: 1, revision: 1, title: "Garden club", terms: ["Yarrow"], contactId: contact.id, contact, suggested: true };
    vi.mocked(scribeVocabulary)
      .mockResolvedValueOnce({ contacts: [contact], lists: [list] })
      .mockResolvedValueOnce({ contacts: [], lists: [{ ...list, suggested: false }] });
    render(() => <FullTranscript />);
    fireEvent.click(await screen.findByRole("button", { name: /^Transcribe/ }));
    fireEvent.click(await screen.findByText("Vocabulary lists"));
    expect(await screen.findByText("Suggested for Morgan")).toBeTruthy();
    fireEvent.click(screen.getByText("Add terms"));
    await screen.findByText(/This list or its contact changed/);
    expect(screen.queryByText("Suggested for Morgan")).toBeNull();
    fireEvent.click(within(screen.getByRole("dialog", { name: "Vocabulary lists" })).getByLabelText("Close"));
    expect(await screen.findByRole("textbox")).toHaveValue("Alex");
  });

  it("waits for a new quote after clearing the proposed name", async () => {
    vi.mocked(estimateTranscription).mockResolvedValue({ credits: 48, keyterms: [], quote: "empty" });
    render(() => <FullTranscript />);
    fireEvent.click((await screen.findByText(/about 58 credits/)).closest("button") as HTMLButtonElement);
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("textbox")).toHaveProperty("value", "Alex");
    fireEvent.click(dialog.getByText("Clear"));
    expect(dialog.getByText("Transcribe")).toHaveProperty("disabled", true);
    await dialog.findByText("about 48 credits");
    fireEvent.click(dialog.getByText("Transcribe"));
    await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "empty", [], false, "original", "elevenlabs/scribe_v3", null));
  });

  it("shows the source of prefilled corrections and only sends the edited terms on the new quote", async () => {
    const keyterms = ["Alex", "Robin", "Café", "Maple Studio"];
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({
      correctedTerms: ["Café", "Maple Studio"], estimate: { credits: 58, keyterms, quote: "prefilled" },
    }));
    vi.mocked(estimateTranscription).mockResolvedValue({ credits: 58, keyterms: ["Maple Studio"], quote: "maple" });
    vi.mocked(requestTranscription).mockResolvedValue(transcript({ run: DONE }));
    render(() => <FullTranscript />);
    fireEvent.click(await screen.findByRole("button", { name: /^Transcribe/ }));
    const dialog = within(await screen.findByRole("dialog"));
    const terms = dialog.getByLabelText("Terms sent to Scribe");
    const submit = dialog.getByRole("button", { name: "Transcribe" });
    expect(terms).toHaveValue(keyterms.join("\n"));
    expect(terms).toHaveAttribute("rows", "4");
    expect(terms).toHaveAccessibleDescription("From earlier corrections with this contact · Café, Maple Studio");
    expect(submit).toBeEnabled();

    fireEvent.input(terms, { target: { value: "Alex\n CAFE\u0301 " } });
    expect(dialog.getByText("From earlier corrections with this contact · Café")).toBeVisible();
    expect(submit).toBeDisabled();
    fireEvent.click(dialog.getByText("Clear"));
    expect(terms).toHaveValue("");
    expect(terms).toHaveAttribute("rows", "4");
    expect(dialog.queryByText(/From earlier corrections/)).toBeNull();
    fireEvent.input(terms, { target: { value: "Maple Studio" } });
    expect(dialog.getByText("From earlier corrections with this contact · Maple Studio")).toBeVisible();
    await waitFor(() => expect(submit).toBeEnabled());
    expect(estimateTranscription).toHaveBeenLastCalledWith(1, ["Maple Studio"], expect.any(AbortSignal));
    expect(requestTranscription).not.toHaveBeenCalled();
    fireEvent.click(submit);
    await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "maple", ["Maple Studio"], false, "original", "elevenlabs/scribe_v3", null));
  });

  it("requires reopening the first estimate if the earlier corrections change while reviewing it", async () => {
    const client = new QueryClient();
    const key = queryKeys.recordingTranscript(1);
    client.setQueryData(key, transcript({
      correctedTerms: ["Maple Studio"], estimate: { credits: 58, keyterms: ["Alex", "Maple Studio"], quote: "before" },
    }));
    render(() => <FullTranscript />, client);
    fireEvent.click(await screen.findByRole("button", { name: /^Transcribe/ }));
    expect(await screen.findByRole("textbox")).toHaveValue("Alex\nMaple Studio");
    client.setQueryData(key, transcript());
    expect(await screen.findByRole("alert")).toHaveTextContent("Earlier corrections changed. Reopen to review the latest terms.");
    expect(screen.getByRole("button", { name: "Transcribe" })).toBeDisabled();
    expect(requestTranscription).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Cancel"));
    fireEvent.click(screen.getByRole("button", { name: /^Transcribe/ }));
    expect(await screen.findByRole("textbox")).toHaveValue("Alex");
    expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled();
  });

  it("suggests levelling only on opening and leaves the choice to the user", async () => {
    vi.mocked(fetchLevellingSuggestion).mockResolvedValue(true);
    vi.mocked(requestTranscription).mockResolvedValue(transcript({ run: DONE }));
    render(() => <FullTranscript />);
    const button = await screen.findByRole("button", { name: /^Transcribe/ });
    expect(fetchLevellingSuggestion).not.toHaveBeenCalled();
    fireEvent.click(button);
    const hint = await screen.findByText(/Some speech is much quieter/);
    expect(screen.getByRole("radio", { name: /^Level the volume/ })).toHaveAccessibleDescription(hint.textContent ?? "");
    expect(screen.getByRole("radio", { name: /^Original/ })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: /^Level the volume/ }));
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));
    await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "quote-1", ["Alex"], false, "levelled", "elevenlabs/scribe_v3", null));
  });

  it("skips analysis when levelling is unavailable for a first run", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ levellingUnavailable: "Needs ffmpeg" }));
    render(() => <FullTranscript />);
    fireEvent.click(await screen.findByRole("button", { name: /^Transcribe/ }));
    expect(await screen.findByRole("radio", { name: /^Level the volume/ })).toBeDisabled();
    expect(fetchLevellingSuggestion).not.toHaveBeenCalled();
    expect(screen.getByRole("radio", { name: /^Original/ })).toBeChecked();
  });

  it("ignores a late suggestion after switching recordings and tolerates failure", async () => {
    let finish = (_value: boolean) => {};
    vi.mocked(fetchLevellingSuggestion).mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockRejectedValueOnce(new Error("offline"));
    const [id, setId] = createSignal(1);
    render(() => <FullTranscript id={id()} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Transcribe/ }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.input(dialog.getByRole("textbox"), { target: { value: "Private draft" } });
    setId(2);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(await screen.findByRole("button", { name: /^Transcribe/ }));
    expect(await screen.findByRole("textbox")).toHaveProperty("value", "Alex");
    await waitFor(() => expect(fetchLevellingSuggestion).toHaveBeenCalledWith(2, expect.any(AbortSignal)));
    expect(vi.mocked(fetchLevellingSuggestion).mock.calls[0][1].aborted).toBe(true);
    finish(true);
    expect(await screen.findByRole("radio", { name: /^Original/ })).toBeChecked();
    expect(screen.queryByText(/Some speech is much quieter/)).toBeNull();
    expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled();
    fireEvent.click(screen.getByText("Cancel"));
    expect(vi.mocked(fetchLevellingSuggestion).mock.calls[1][1].aborted).toBe(true);
  });

  it("transcribes after a confirmation that shows the estimate and the balance", async () => {
    vi.mocked(requestTranscription).mockResolvedValue(transcript({ run: { ...DONE, status: "sending", turns: null, finishedAt: null } }));
    const view = render(() => <FullTranscript />);
    const button = (await view.findByText(/about 58 credits/)).closest("button") as HTMLButtonElement;
    expect(button.textContent).toBe("Transcribe · about 58 credits");
    expect(fetchTranscriptionStatus).not.toHaveBeenCalled();
    fireEvent.click(button);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("radio", { name: /^Original audio/ })).toHaveProperty("checked", true);
    expect(dialog.textContent).toContain("about 58 credits");
    await waitFor(() => expect(dialog.textContent).toContain("88,000"));
    expect(dialog.textContent).toContain("Terms sent to Scribe");
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));

    await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "quote-1", ["Alex"], false, "original", "elevenlabs/scribe_v3", null));
    await waitFor(() => expect(view.getByRole("status").textContent).toBe("Transcribing…"));
  });

  it("gives a recording under a minute in seconds", async () => {
    render(() => <FullTranscript durationMs={40_000} />);
    fireEvent.click((await screen.findByText(/about \d+ credits/)).closest("button") as HTMLButtonElement);
    const dialog = await screen.findByRole("dialog", { name: "Transcribe this recording?" });
    expect(dialog.textContent).toContain("The audio (40s) goes to ElevenLabs Scribe.");
  });

  it("shows a finished transcript with its engine and date", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE }));
    const view = render(() => <FullTranscript />);
    const list = await view.findByRole("list", { name: "Transcript" });
    expect(list.textContent).toContain("Hi, it's Alex. Is now a good time?");
    expect(list.textContent).toContain("Speaker 2");
    expect(view.container.textContent).toContain("Scribe v3 ·");
    expect(view.queryByRole("button", { name: /Transcribe/ })).toBeNull();
  });

  it("moves only the selected speaker’s turns and copies the updated transcript", async () => {
    const turns = ["Say the department.", "Repairs.", "Please hold.", "Hello?", "How can I help?"].map((text, i) => ({
      speakerId: i % 2 ? "b" : "a", speaker: i % 2 ? "Alex" : "Casey", text, start: i * 3, time: "12:11",
    }));
    const speakers = [
      { id: "a", name: "Casey", label: "Speaker 1", turnCount: 3, samples: [] },
      { id: "b", name: "Alex", label: "Speaker 2", turnCount: 2, samples: [] },
    ];
    const corrected = turns.map((turn, i) => i === 0 || i === 2
      ? { ...turn, speakerId: "c", speaker: "Automated system", originalSpeakerId: "a" } : turn);
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: { ...DONE, revision: "before", turns, speakers } }));
    vi.mocked(editTranscript).mockResolvedValue(transcript({ run: {
      ...DONE, revision: "after", turns: corrected, speakers: [...speakers, { id: "c", name: "Automated system", label: "Speaker 3", turnCount: 2, samples: [] }],
    } }));
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const view = render(() => <FullTranscript />);
    fireEvent.click(await view.findByRole("button", { name: "Change speaker at 0:00, Casey" }));
    const through = screen.getByLabelText("Through") as HTMLSelectElement;
    expect([...through.options].map(option => option.value)).toEqual(["0", "2", "4"]);
    fireEvent.change(through, { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Assign to"), { target: { value: "auto" } });
    fireEvent.click(screen.getByRole("button", { name: "Save 2 turns" }));
    await view.findByRole("button", { name: "Change speaker at 0:00, Automated system" });
    expect(editTranscript).toHaveBeenCalledWith(1, {
      runId: 1, previous: { a: "Casey", b: "Alex" }, revision: "before", edit: { from: 0, through: 2, target: { name: "Automated system" } },
    });
    fireEvent.click(view.getByRole("button", { name: "Copy transcript" }));
    expect(writeText).toHaveBeenCalledWith(corrected.map(turn => `${turn.time} ${turn.speaker}: ${turn.text}`).join("\n"));
    fireEvent.click(view.getByRole("button", { name: "Change speaker at 0:06, Automated system" }));
    fireEvent.change(screen.getByLabelText("Assign to"), { target: { value: "restore" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(editTranscript).toHaveBeenLastCalledWith(1, expect.objectContaining({
      revision: "after", edit: { from: 2, through: 2, target: null },
    })));
  });

  it("copies the whole transcript as the card shows it, including turns not shown, and says so", async () => {
    const turns = Array.from({ length: 8 }, (_, i) => ({ speakerId: `speaker_${i % 2}`, speaker: `Speaker ${(i % 2) + 1}`, start: i * 10, time: `12:1${i}`, text: `Line ${i + 1} of the call.` }));
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: { ...DONE, turns } }));
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const view = render(() => <FullTranscript />);
    await view.findByRole("list", { name: "Transcript" });
    expect(view.container.textContent).not.toContain("Line 8 of the call.");

    fireEvent.click(view.getByRole("button", { name: "Copy transcript" }));
    await waitFor(() => expect(view.getByRole("button", { name: "Copied" })).toBeTruthy());
    expect(writeText).toHaveBeenCalledWith(turns.map((turn) => `${turn.time} ${turn.speaker}: ${turn.text}`).join("\n"));
    expect(writeText.mock.calls[0]?.[0]).toMatch(/^12:10 Speaker 1: Line 1 of the call\.\n12:11 Speaker 2: Line 2 of the call\./);
    expect(view.getByRole("status").textContent).toBe("Copied the transcript");
  });

  it("says when the browser refuses to copy", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE }));
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => { throw new DOMException("Denied", "NotAllowedError"); }) }, configurable: true });
    const view = render(() => <FullTranscript />);
    fireEvent.click(await view.findByRole("button", { name: "Copy transcript" }));
    expect((await view.findByRole("alert")).textContent).toBe("Could not copy. Select the transcript and copy it instead.");
    expect(view.getByRole("button", { name: "Copy transcript" })).toBeTruthy();
  });

  it("suggests the other speaker and waits for confirmation before saving their name", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(named({}));
    vi.mocked(editTranscript).mockImplementation(async (_id, change) => named("names" in change ? change.names : {}));
    const view = render(() => <FullTranscript />);
    const ask = await view.findByRole("group", { name: "Name Speaker 1" });
    expect(ask.textContent).toContain("Who is Speaker 1?");
    expect(ask.textContent).toContain("“Hi, it's Alex. Is now a good time?”");
    expect(view.queryByRole("group", { name: "Name Speaker 2" })).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Linda Rivera" }));
    await waitFor(() => expect(view.queryByRole("group", { name: "Name Speaker 1" })).toBeNull());
    expect(editTranscript).toHaveBeenCalledWith(1, { names: { speaker_0: "Linda Rivera" }, previous: {}, runId: 1 });
    const second = view.getByRole("group", { name: "Name Speaker 2" });
    fireEvent.click(within(second).getByRole("button", { name: /Me.*Suggested/ }));
    await waitFor(() => expect(view.queryByRole("group", { name: "Name Speaker 2" })).toBeNull());
    expect(editTranscript).toHaveBeenLastCalledWith(1, { names: { speaker_0: "Linda Rivera", speaker_1: "Alex Rivera" }, previous: { speaker_0: "Linda Rivera" }, runId: 1 });
    const list = view.getByRole("list", { name: "Transcript" });
    expect(list.textContent).toContain("Linda Rivera");
    expect(list.textContent).toContain("Alex Rivera");
    expect(list.textContent).not.toContain("Speaker 1");
    // Focus leaves the answered question for "Rename speakers", not the top of the page.
    await waitFor(() => expect(document.activeElement).toBe(view.getByRole("button", { name: "Rename speakers" })));
  });

  it.each(["Voicemail", "Automated system"])("saves Me without attributing %s to the caller", async label => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(named({}));
    vi.mocked(editTranscript).mockImplementation(async (_id, change) => named("names" in change ? change.names : {}));
    const view = render(() => <FullTranscript />);
    fireEvent.click(await view.findByRole("button", { name: "Me" }));
    const next = await view.findByRole("group", { name: "Name Speaker 2" });
    expect(editTranscript).toHaveBeenCalledWith(1, { names: { speaker_0: "Alex Rivera" }, previous: {}, runId: 1 });
    expect(within(next).getByRole("button", { name: /Linda Rivera.*Suggested/ })).toBeTruthy();
    fireEvent.click(within(next).getByRole("button", { name: label }));
    await waitFor(() => expect(editTranscript).toHaveBeenLastCalledWith(1, { names: { speaker_0: "Alex Rivera", speaker_1: label }, previous: { speaker_0: "Alex Rivera" }, runId: 1 }));
  });

  it("takes someone else's name, then asks about the other speaker", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(named({}));
    vi.mocked(editTranscript).mockImplementation(async (_id, change) => named("names" in change ? change.names : {}));
    const view = render(() => <FullTranscript />);
    fireEvent.click(await view.findByRole("button", { name: "Someone else…" }));
    // Escape goes back to the choices, with focus where it was.
    fireEvent.keyDown(view.getByLabelText("Name of Speaker 1"), { key: "Escape" });
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Someone else…" }));
    fireEvent.click(view.getByRole("button", { name: "Someone else…" }));
    fireEvent.input(view.getByLabelText("Name of Speaker 1"), { target: { value: "  Sam   Placeholder " } });
    fireEvent.click(view.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(editTranscript).toHaveBeenCalledWith(1, { names: { speaker_0: "Sam Placeholder" }, previous: {}, runId: 1 }));
    const next = await view.findByRole("group", { name: "Name Speaker 2" });
    expect(next.textContent).toContain("Who is Speaker 2?");
    await waitFor(() => expect(document.activeElement).toBe(within(next).getByRole("button", { name: "Me" })));
  });

  it("offers Me first when only one side was recorded, and says so", async () => {
    const one = named({});
    if (!one.run) throw new Error("no run");
    one.run.speakers = one.run.speakers?.slice(0, 1) ?? null;
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(one);
    const view = render(() => <FullTranscript />);
    const ask = await view.findByRole("group", { name: "Name Speaker 1" });
    expect(ask.textContent).toContain("Scribe heard one voice, so perhaps only one side was recorded.");
    expect(ask.querySelectorAll("button")[0]?.textContent).toBe("Me");
  });

  it("offers no Me when Timeline has no name for the owner, so no pronoun is stored", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue({ ...named({}), parties: { self: null, others: ["Linda Rivera"], allOthers: true } });
    const view = render(() => <FullTranscript />);
    const ask = await view.findByRole("group", { name: "Name Speaker 1" });
    expect([...ask.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Linda Rivera", "Voicemail", "Automated system", "Someone else…"]);
  });

  it("renames only the selected speaker and clears the names", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(named({ speaker_0: "Alex Rivera", speaker_1: "Linda Rivera" }));
    vi.mocked(editTranscript).mockImplementation(async (_id, change) => named("names" in change ? change.names : {}));
    const view = render(() => <FullTranscript />);
    fireEvent.click(await view.findByRole("button", { name: "Rename speakers" }));
    const first = view.getByRole("group", { name: "Name Speaker 1" });
    expect(first.textContent).toContain("Speaker 1 is Alex Rivera");
    await waitFor(() => expect(document.activeElement).toBe(within(first).getByRole("button", { name: "Me" })));
    expect(view.getByRole("group", { name: "Name Speaker 2" })).toBeTruthy();
    const choice = within(first).getByRole("button", { name: "Linda Rivera" });
    choice.focus();
    fireEvent.click(choice);
    await waitFor(() => expect(editTranscript).toHaveBeenLastCalledWith(1, { names: { speaker_0: "Linda Rivera", speaker_1: "Linda Rivera" }, previous: { speaker_0: "Alex Rivera", speaker_1: "Linda Rivera" }, runId: 1 }));
    // The question stays in place with the same buttons, so focus does too.
    await waitFor(() => expect(view.getByRole("group", { name: "Name Speaker 1" }).textContent).toContain("Speaker 1 is Linda Rivera"));
    expect(document.activeElement).toBe(choice);
    fireEvent.click(view.getByRole("button", { name: "Clear names" }));
    await waitFor(() => expect(editTranscript).toHaveBeenLastCalledWith(1, { names: {}, previous: { speaker_0: "Linda Rivera", speaker_1: "Linda Rivera" }, runId: 1 }));
    fireEvent.click(view.getByRole("button", { name: "Done" }));
  });

  it("closes the name field once a typed rename is saved", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(named({ speaker_0: "Alex Rivera", speaker_1: "Linda Rivera" }));
    vi.mocked(editTranscript).mockImplementation(async (_id, change) => named("names" in change ? change.names : {}));
    const view = render(() => <FullTranscript />);
    fireEvent.click(await view.findByRole("button", { name: "Rename speakers" }));
    const second = view.getByRole("group", { name: "Name Speaker 2" });
    fireEvent.click(within(second).getByRole("button", { name: "Someone else…" }));
    fireEvent.input(view.getByLabelText("Name of Speaker 2"), { target: { value: "Sam Placeholder" } });
    fireEvent.click(view.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(view.getByRole("group", { name: "Name Speaker 2" }).textContent).toContain("Speaker 2 is Sam Placeholder"));
    await waitFor(() => expect(view.queryByLabelText("Name of Speaker 2")).toBeNull());
    expect(document.activeElement).toBe(within(view.getByRole("group", { name: "Name Speaker 2" })).getByRole("button", { name: "Someone else…" }));
  });

  it("leaves focus where it went while a slow save was pending", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(named({}));
    const reply = Promise.withResolvers<RecordingTranscript>();
    vi.mocked(editTranscript).mockReturnValue(reply.promise);
    const view = render(() => (
      <>
        <FullTranscript />
        <button type="button">Elsewhere</button>
      </>
    ));
    const you = await view.findByRole("button", { name: "Me" });
    you.focus();
    fireEvent.click(you);
    const elsewhere = view.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();
    reply.resolve(named({ speaker_0: "Alex Rivera", speaker_1: "Linda Rivera" }));
    await waitFor(() => expect(view.getByRole("button", { name: "Rename speakers" })).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(elsewhere);
  });

  it("does not suggest a remaining name when a participant is hidden", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue({ ...named({ speaker_0: "Alex Rivera" }), parties: { ...PARTIES, allOthers: false } });
    const view = render(() => <FullTranscript />);
    const next = await view.findByRole("group", { name: "Name Speaker 2" });
    expect(within(next).queryByText("Suggested")).toBeNull();
  });

  it("leaves focus where it went while a slow typed rename was pending", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(named({ speaker_0: "Alex Rivera", speaker_1: "Linda Rivera" }));
    const reply = Promise.withResolvers<RecordingTranscript>();
    vi.mocked(editTranscript).mockReturnValue(reply.promise);
    const view = render(() => (
      <>
        <FullTranscript />
        <button type="button">Elsewhere</button>
      </>
    ));
    fireEvent.click(await view.findByRole("button", { name: "Rename speakers" }));
    fireEvent.click(within(view.getByRole("group", { name: "Name Speaker 2" })).getByRole("button", { name: "Someone else…" }));
    const field = view.getByLabelText("Name of Speaker 2");
    await waitFor(() => expect(document.activeElement).toBe(field));
    fireEvent.input(view.getByLabelText("Name of Speaker 2"), { target: { value: "Sam Placeholder" } });
    fireEvent.click(view.getByRole("button", { name: "Save" }));
    const elsewhere = view.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();
    reply.resolve(named({ speaker_0: "Alex Rivera", speaker_1: "Sam Placeholder" }));
    await waitFor(() => expect(view.queryByLabelText("Name of Speaker 2")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(elsewhere);
  });

  it("shows why naming was refused", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(named({}));
    vi.mocked(editTranscript).mockRejectedValue(new Error("The recording's text has changed since it was transcribed, so it was left as it was"));
    const view = render(() => <FullTranscript />);
    fireEvent.click(await view.findByRole("button", { name: "Me" }));
    expect((await view.findByRole("alert")).textContent).toBe("The recording's text has changed since it was transcribed, so it was left as it was");
  });

  it("warns before paying again after an interrupted attempt", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({
      possiblyCharged: true,
      run: { ...DONE, speakerLimit: 4, status: "interrupted", turns: null, canRetry: true, error: "The service stopped while sending; ElevenLabs may have charged for it" },
    }));
    vi.mocked(requestTranscription).mockRejectedValue(new Error("What would be sent or charged has changed; check it and confirm again"));
    const view = render(() => <FullTranscript />);
    expect((await view.findByRole("alert")).textContent).toContain("may have charged");
    fireEvent.click(view.getByRole("button", { name: /Try again/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Pay to transcribe again?");
    expect(within(dialog).getByLabelText("Speaker limit")).toHaveValue("4");
    fireEvent.click(screen.getByRole("button", { name: "Pay again" }));
    await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "quote-1", ["Alex"], true, "original", "elevenlabs/scribe_v3", 4));
    await waitFor(() => expect(dialog.textContent).toContain("What would be sent or charged has changed"));
  });

  it("says why a recording cannot be transcribed, without a button", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ unavailable: "Transcription needs the macOS service" }));
    const view = render(() => <FullTranscript />);
    await waitFor(() => expect(view.container.textContent).toContain("Transcription needs the macOS service."));
    expect(view.queryByRole("button", { name: /Transcribe/ })).toBeNull();
  });

  it("keeps the card in place while the dialog loads the balance, and refuses an estimate the plan cannot cover", async () => {
    const balance = Promise.withResolvers<Awaited<ReturnType<typeof fetchTranscriptionStatus>>>();
    vi.mocked(fetchTranscriptionStatus).mockReturnValue(balance.promise);
    const view = render(() => <FullTranscript />);
    const button = (await view.findByText(/about 58 credits/)).closest("button") as HTMLButtonElement;
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Checking…");
    expect(view.container.textContent).toContain("Transcribe · about 58 credits");

    balance.resolve({
      key: { name: "ELEVENLABS_API_KEY", label: "Key", source: "store", updatedAt: null, origin: null },
      balance: { remaining: 40, limit: 100_000, resetsAt: null },
      balanceError: null,
    });
    await waitFor(() => expect(dialog.textContent).toContain("does not have enough credits"));
    expect(screen.getByRole("button", { name: "Transcribe" })).toBeDisabled();
  });

  describe("new versions", () => {
    const NEW: NonNullable<RecordingTranscript["newVersion"]> = {
      ...DONE,
      id: 2,
      words: 31,
      requestedAt: "2026-12-11T09:00:00.000Z",
      finishedAt: "2026-12-11T09:01:00.000Z",
      turns: null,
      speakers: null,
    };
    const COMPARISON: TranscriptComparison = {
      current: { ...DONE, speakerCount: 2 },
      other: { ...NEW, speakerCount: 2 },
      stretches: [
        { start: 30, end: 60, from: "12:12:05", to: "12:12:35", changed: 9, current: [], other: [{ speaker: "Speaker 2", parts: [{ text: "Thursday works for me.", changed: true }] }] },
        { start: 60, end: 90, from: "12:12:35", to: "12:13:05", changed: 2, current: [{ speaker: "Speaker 1", parts: [{ text: "See you then.", changed: false }] }], other: [{ speaker: "Speaker 1", parts: [{ text: "See you then.", changed: false }] }] },
        { start: 90, end: 120, from: "12:13:05", to: "12:13:35", changed: 4, current: [], other: [{ speaker: "Speaker 2", parts: [{ text: "Bye now.", changed: true }] }] },
        { start: 120, end: 150, from: "12:13:35", to: "12:14:05", changed: 3, current: [], other: [{ speaker: "Speaker 2", parts: [{ text: "Cheers.", changed: true }] }] },
      ],
      carriedNames: [],
      currentNames: { speaker_0: "Alex Rivera", speaker_1: "Linda Rivera" },
    };

    afterEach(() => {
      vi.mocked(chooseTranscript).mockReset();
      vi.mocked(fetchTranscriptComparison).mockReset();
    });

    it("offers a new version from the footer, saying the current transcript stays", async () => {
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE }));
      vi.mocked(requestTranscription).mockResolvedValue(transcript({ run: DONE, newVersion: { ...NEW, status: "sending", words: null, finishedAt: null } }));
      render(() => <FullTranscript />);
      fireEvent.click(await screen.findByRole("button", { name: "Regenerate…" }));
      const dialog = await screen.findByRole("dialog", { name: "Make a new version of this transcript?" });
      expect(dialog.textContent).toContain("The current transcript stays until you choose the new one.");
      fireEvent.click(within(dialog).getByRole("radio", { name: /^Original audio/ }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Generate" }));
      await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "quote-1", ["Alex"], false, "original", "elevenlabs/scribe_v3", null));
      expect(await screen.findByText("Making a new version…")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Regenerate…" })).toBeNull();
      // The current transcript stays on the card meanwhile.
      expect(screen.getByText("Yes, go ahead.")).toBeTruthy();
    });

    it("shows where a ready version differs, a few stretches first, and uses it when chosen", async () => {
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE, newVersion: NEW }));
      vi.mocked(fetchTranscriptComparison).mockResolvedValue(COMPARISON);
      vi.mocked(chooseTranscript).mockResolvedValue(transcript({ run: { ...DONE, id: 2 }, previous: DONE }));
      render(() => <FullTranscript />);
      expect(await screen.findByText(/A new version is ready, with 18 more words\./)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Compare" }));
      const dialog = await screen.findByRole("dialog", { name: "Compare transcripts" });
      await within(dialog).findByText("Thursday works for me.");
      expect(vi.mocked(fetchTranscriptComparison).mock.calls[0]?.slice(0, 2)).toEqual([1, 2]);
      expect(dialog.textContent).toContain("13 words now, 31 words in the other; both found 2 speakers.");
      // The three stretches that differ most, in time order; the fourth waits.
      expect(within(dialog).getAllByRole("button", { name: /^Play / }).map((button) => button.getAttribute("aria-label"))).toEqual([
        "Play 12:12:05 to 12:12:35",
        "Play 12:13:05 to 12:13:35",
        "Play 12:13:35 to 12:14:05",
      ]);
      expect(within(dialog).getByText("Thursday works for me.").tagName).toBe("MARK");
      fireEvent.click(within(dialog).getByRole("button", { name: "Show them" }));
      expect(within(dialog).getAllByRole("button", { name: /^Play / })).toHaveLength(4);
      expect(within(dialog).getAllByText("See you then.")).toHaveLength(2);
      fireEvent.click(within(dialog).getByRole("button", { name: "Use new version" }));
      await waitFor(() => expect(chooseTranscript).toHaveBeenCalledWith(1, 2, 1, { id: 2, status: "done" }, undefined));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(await screen.findByRole("button", { name: "Compare with previous" })).toBeTruthy();
    });

    it("offers neither another version nor a switch back while a ready one waits", async () => {
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE, newVersion: NEW, previous: { ...NEW, id: 3 } }));
      render(() => <FullTranscript />);
      expect(await screen.findByText(/A new version is ready/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Regenerate…" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Compare with previous" })).toBeNull();
    });

    it("keeps the names that match by who was talking, unless told not to", async () => {
      const carried: TranscriptComparison = {
        ...COMPARISON,
        carriedNames: [{ speakerId: "speaker_0", label: "Speaker 1", name: "Alex Rivera" }, { speakerId: "speaker_1", label: "Speaker 2", name: "Linda Rivera" }],
      };
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE, newVersion: NEW }));
      vi.mocked(fetchTranscriptComparison).mockResolvedValue(carried);
      vi.mocked(chooseTranscript).mockResolvedValue(transcript({ run: { ...DONE, id: 2 }, previous: DONE }));
      render(() => <FullTranscript />);
      fireEvent.click(await screen.findByRole("button", { name: "Compare" }));
      const dialog = await screen.findByRole("dialog", { name: "Compare transcripts" });
      const keep = await within(dialog).findByRole("checkbox", { name: /^Keep the names/ });
      expect(keep.closest("label")?.textContent).toContain("Speaker 1 as Alex Rivera, Speaker 2 as Linda Rivera.");
      expect(keep).toHaveProperty("checked", true);
      fireEvent.click(within(dialog).getByRole("button", { name: "Use new version" }));
      await waitFor(() => expect(chooseTranscript).toHaveBeenCalledWith(1, 2, 1, { id: 2, status: "done" }, {
        names: { speaker_0: "Alex Rivera", speaker_1: "Linda Rivera" },
        namesFrom: { speaker_0: "Alex Rivera", speaker_1: "Linda Rivera" },
      }));
    });

    it("shows a changed speaker limit and leaves copying names off when a voice splits", async () => {
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE, newVersion: NEW }));
      vi.mocked(fetchTranscriptComparison).mockResolvedValue({
        ...COMPARISON,
        current: { ...COMPARISON.current, speakerLimit: 2 },
        other: { ...COMPARISON.other, words: DONE.words, speakerCount: 3 },
        stretches: [{ start: 0, end: 10, from: "12:11:35", to: "12:11:45", changed: 0, current: [], other: [] }],
        carriedNames: [{ speakerId: "speaker_0", label: "Speaker 1", name: "Alex Rivera" }],
      });
      vi.mocked(chooseTranscript).mockResolvedValue(transcript({ run: { ...DONE, id: 2 }, previous: DONE }));
      render(() => <FullTranscript />);
      fireEvent.click(await screen.findByRole("button", { name: "Compare" }));
      const dialog = await screen.findByRole("dialog", { name: "Compare transcripts" });
      expect(await within(dialog).findByRole("checkbox", { name: /^Keep the names/ })).toHaveProperty("checked", false);
      expect(dialog.textContent).toContain("The words match, but the speakers differ.");
      expect(dialog.textContent).toContain("2 speakers (limit 2) now and 3 speakers (auto) in the other");
      fireEvent.click(within(dialog).getByRole("button", { name: "Use new version" }));
      await waitFor(() => expect(chooseTranscript).toHaveBeenCalledWith(1, 2, 1, { id: 2, status: "done" }, undefined));
    });

    it("chooses without names when the owner unticks them", async () => {
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE, newVersion: NEW }));
      vi.mocked(fetchTranscriptComparison).mockResolvedValue({ ...COMPARISON, carriedNames: [{ speakerId: "speaker_0", label: "Speaker 1", name: "Alex Rivera" }] });
      vi.mocked(chooseTranscript).mockResolvedValue(transcript({ run: { ...DONE, id: 2 }, previous: DONE }));
      render(() => <FullTranscript />);
      fireEvent.click(await screen.findByRole("button", { name: "Compare" }));
      const dialog = await screen.findByRole("dialog", { name: "Compare transcripts" });
      fireEvent.click(await within(dialog).findByRole("checkbox", { name: /^Keep the names/ }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Use new version" }));
      await waitFor(() => expect(chooseTranscript).toHaveBeenCalledWith(1, 2, 1, { id: 2, status: "done" }, undefined));
    });

    it("keeping the current one settles the offer", async () => {
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE, newVersion: NEW }));
      vi.mocked(fetchTranscriptComparison).mockResolvedValue(COMPARISON);
      vi.mocked(chooseTranscript).mockResolvedValue(transcript({ run: DONE }));
      render(() => <FullTranscript />);
      fireEvent.click(await screen.findByRole("button", { name: "Compare" }));
      const dialog = await screen.findByRole("dialog", { name: "Compare transcripts" });
      fireEvent.click(await within(dialog).findByRole("button", { name: "Keep current" }));
      await waitFor(() => expect(chooseTranscript).toHaveBeenCalledWith(1, 1, 1, { id: 2, status: "done" }, undefined));
      await waitFor(() => expect(screen.queryByText(/A new version is ready/)).toBeNull());
    });

    it("defaults to levelled audio each time regeneration opens", async () => {
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE }));
      vi.mocked(requestTranscription).mockResolvedValue(transcript({ run: DONE, newVersion: { ...NEW, status: "sending", preparation: "levelled", words: null, finishedAt: null } }));
      render(() => <FullTranscript />);
      fireEvent.click(await screen.findByRole("button", { name: "Regenerate…" }));
      const first = await screen.findByRole("dialog");
      expect(within(first).getByRole("radio", { name: /^Level the volume/ })).toHaveProperty("checked", true);
      fireEvent.change(within(first).getByLabelText("Speaker limit"), { target: { value: "2" } });
      fireEvent.click(within(first).getByRole("radio", { name: /^Original audio/ }));
      fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
      expect(requestTranscription).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Regenerate…" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByRole("radio", { name: /^Level the volume/ })).toHaveProperty("checked", true);
      fireEvent.click(within(dialog).getByRole("button", { name: "Generate" }));
      await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "quote-1", ["Alex"], false, "levelled", "elevenlabs/scribe_v3", null));
      expect(await screen.findByText("Making a new version, levelled…")).toBeTruthy();
    });

    it("sends the model chosen, and says when a newer one is available", async () => {
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: { ...DONE, engine: "elevenlabs/scribe_v2", olderInputs: "model" } }));
      vi.mocked(requestTranscription).mockResolvedValue(transcript({ run: DONE }));
      const { container } = render(() => <FullTranscript />);
      await screen.findByRole("button", { name: "Regenerate…" });
      expect(container.textContent).toContain("Scribe v3 is available");
      fireEvent.click(screen.getByRole("button", { name: "Regenerate…" }));
      const dialog = await screen.findByRole("dialog");
      expect(fetchLevellingSuggestion).not.toHaveBeenCalled();
      const model = within(dialog).getByRole("combobox", { name: "Model" }) as HTMLSelectElement;
      expect([...model.options].map((option) => option.textContent)).toEqual(["Scribe v3", "Scribe v2"]);
      expect(model.value).toBe("elevenlabs/scribe_v3");
      const limit = within(dialog).getByLabelText("Speaker limit") as HTMLSelectElement;
      expect(limit.selectedOptions[0]?.textContent).toBe("Auto");
      fireEvent.change(limit, { target: { value: "4" } });
      fireEvent.change(model, { target: { value: "elevenlabs/scribe_v2" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Generate" }));
      await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "quote-1", ["Alex"], false, "levelled", "elevenlabs/scribe_v2", 4));
    });

    it("falls back to original when a refused request refreshes levelling availability", async () => {
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE }));
      vi.mocked(requestTranscription).mockRejectedValueOnce(new Error("Levelling unavailable")).mockResolvedValue(transcript({ run: DONE }));
      render(() => <FullTranscript />);
      fireEvent.click(await screen.findByRole("button", { name: "Regenerate…" }));
      const dialog = within(await screen.findByRole("dialog"));
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE, levellingUnavailable: "Missing ffmpeg" }));
      fireEvent.click(dialog.getByRole("button", { name: "Generate" }));
      await dialog.findByText("Missing ffmpeg");
      expect(dialog.getByRole("radio", { name: /^Original audio/ })).toHaveProperty("checked", true);
      fireEvent.click(dialog.getByRole("button", { name: "Generate" }));
      await waitFor(() => expect(requestTranscription).toHaveBeenLastCalledWith(1, "quote-1", ["Alex"], false, "original", "elevenlabs/scribe_v3", null));
    });

    it("says what levelling needs where it is not available", async () => {
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE, levellingUnavailable: "Levelling needs ffmpeg on the Timeline host (brew install ffmpeg)" }));
      vi.mocked(requestTranscription).mockResolvedValue(transcript({ run: DONE }));
      render(() => <FullTranscript />);
      fireEvent.click(await screen.findByRole("button", { name: "Regenerate…" }));
      const dialog = await screen.findByRole("dialog");
      const level = within(dialog).getByRole("radio", { name: /^Level the volume/ });
      expect(level).toHaveProperty("disabled", true);
      expect(level.closest("label")?.textContent).toContain("Levelling needs ffmpeg on the Timeline host (brew install ffmpeg)");
      expect(within(dialog).getByRole("radio", { name: /^Original audio/ })).toHaveProperty("checked", true);
      fireEvent.click(within(dialog).getByRole("button", { name: "Generate" }));
      await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "quote-1", ["Alex"], false, "original", "elevenlabs/scribe_v3", null));
    });

    it("names a levelled version on the card and in the comparison", async () => {
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: { ...DONE, preparation: "levelled" }, newVersion: { ...NEW, preparation: "levelled" } }));
      vi.mocked(fetchTranscriptComparison).mockResolvedValue(COMPARISON);
      const { container } = render(() => <FullTranscript />);
      expect(await screen.findByText(/A levelled version is ready/)).toBeTruthy();
      expect(container.textContent).toMatch(/Scribe v3 · levelled · /);
      fireEvent.click(screen.getByRole("button", { name: "Compare" }));
      const dialog = await screen.findByRole("dialog", { name: "Compare transcripts" });
      expect(await within(dialog).findByText(/^New · levelled · /)).toBeTruthy();
    });

    it("restores the current transcript's empty terms after dismissing a failed version", async () => {
      const error = "ElevenLabs returned an error (HTTP 503); ElevenLabs may have charged for it";
      const current = transcript({
        run: { ...DONE, creditsEstimate: 48 },
        possiblyCharged: true,
        estimate: { credits: 48, keyterms: [], quote: "current" },
      });
      vi.mocked(fetchRecordingTranscript).mockResolvedValue({
        ...current,
        newVersion: { ...NEW, status: "interrupted", words: null, error, canRetry: true },
        estimate: { credits: 58, keyterms: ["Yarrow", "Garden club"], quote: "retry" },
      });
      vi.mocked(chooseTranscript).mockResolvedValue(current);
      render(() => <FullTranscript />);
      expect((await screen.findByRole("alert")).textContent).toBe(`The new version failed: ${error} The transcript above is unchanged. `);
      fireEvent.click(screen.getByRole("button", { name: "Regenerate…" }));
      const retry = within(await screen.findByRole("dialog"));
      const terms = retry.getByLabelText("Terms sent to Scribe");
      expect(terms).toHaveValue("Yarrow\nGarden club");
      expect(retry.getByText("about 58 credits")).toBeVisible();
      fireEvent.input(terms, { target: { value: "Unsaved draft" } });
      expect(retry.getByRole("button", { name: "Pay again" })).toBeDisabled();
      fireEvent.click(retry.getByText("Cancel"));
      expect(requestTranscription).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      await waitFor(() => expect(chooseTranscript).toHaveBeenCalledWith(1, 1, 1, { id: 2, status: "interrupted" }, undefined));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "Regenerate…" }));
      const regenerate = within(await screen.findByRole("dialog"));
      expect(regenerate.getByLabelText("Terms sent to Scribe")).toHaveValue("");
      expect(regenerate.getByText("about 48 credits")).toBeVisible();
      const sending: RecordingTranscript = {
        ...current,
        newVersion: { ...NEW, status: "sending", preparation: "levelled", creditsEstimate: 48, words: null, finishedAt: null },
      };
      vi.mocked(requestTranscription).mockResolvedValue(sending);
      vi.mocked(fetchRecordingTranscript).mockResolvedValue(sending);
      fireEvent.click(regenerate.getByRole("button", { name: "Pay again" }));
      await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "current", [], true, "levelled", "elevenlabs/scribe_v3", null));
      expect(await screen.findByText("Making a new version, levelled…")).toBeVisible();
    });
  });
});
