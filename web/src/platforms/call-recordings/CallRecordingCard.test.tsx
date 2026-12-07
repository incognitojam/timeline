import { fireEvent, render as renderRaw, screen, waitFor } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchRecordingTranscript, fetchTranscriptionStatus, type RecordingTranscript, requestTranscription } from "../../lib/api";
import type { TimelineEvent } from "../../lib/types";
import { clearCache, populateCache } from "../../lib/identities";
import CallRecordingCard from "./CallRecordingCard";

const authStatus = vi.hoisted(() => ({ authenticated: true, authEnabled: true }));
vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  fetchAuthStatus: vi.fn(async () => ({ ...authStatus })),
  fetchRecordingTranscript: vi.fn(),
  fetchTranscriptionStatus: vi.fn(),
  requestTranscription: vi.fn(),
}));

function render(ui: () => JSX.Element) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderRaw(() => <QueryClientProvider client={client}>{ui()}</QueryClientProvider>);
}

function transcript(overrides: Partial<RecordingTranscript> = {}): RecordingTranscript {
  return { unavailable: null, estimate: { credits: 58, withKeyterms: true, quote: "quote-1" }, possiblyCharged: false, run: null, ...overrides };
}

const DONE: RecordingTranscript["run"] = {
  status: "done",
  engine: "elevenlabs/scribe_v3",
  requestedAt: "2026-12-07T10:00:00.000Z",
  finishedAt: "2026-12-07T10:01:00.000Z",
  creditsEstimate: 58,
  error: null,
  canRetry: false,
  turns: [
    { speaker: "Speaker 1", start: 0.2, time: "12:11", text: "Hi, it's Alex. Is now a good time?" },
    { speaker: "Speaker 2", start: 3.1, time: "12:11", text: "Yes, go ahead." },
  ],
};

beforeEach(() => {
  vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript());
  vi.mocked(fetchTranscriptionStatus).mockResolvedValue({
    key: { name: "ELEVENLABS_API_KEY", label: "Key", source: "store", updatedAt: "2026-12-01T00:00:00.000Z", origin: null },
    balance: { remaining: 88_000, limit: 100_000, resetsAt: null },
    balanceError: null,
  });
});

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
  afterEach(() => {
    clearCache();
    vi.mocked(requestTranscription).mockReset();
  });

  it("shows the call, who it was with, and the app it was in", () => {
    populateCache({ "phone:+447700900123": { name: "John Doe", username: null, contactId: 7, avatarUrl: null, isSelf: false } });
    const { getByText, container } = render(() => <CallRecordingCard event={recordingEvent()} />);
    expect(container.textContent).toContain("Phone call • 2m");
    expect(getByText("John Doe", { selector: "button" })).toBeTruthy();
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
    expect(amrOnly.container.textContent).toContain("Can't be played in a browser: afconvert is only available on macOS");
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

  it("transcribes after a confirmation that shows the estimate and the balance", async () => {
    vi.mocked(requestTranscription).mockResolvedValue(transcript({ run: { ...DONE, status: "sending", turns: null, finishedAt: null } }));
    const view = render(() => <CallRecordingCard event={recordingEvent()} />);
    const button = (await view.findByText(/about 58 credits/)).closest("button") as HTMLButtonElement;
    expect(button.textContent).toBe("Transcribe · about 58 credits");
    expect(fetchTranscriptionStatus).not.toHaveBeenCalled();
    fireEvent.click(button);

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("about 58 credits");
    await waitFor(() => expect(dialog.textContent).toContain("88,000"));
    expect(dialog.textContent).toContain("names of the people on the call");
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));

    await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "quote-1", false));
    await waitFor(() => expect(view.getByRole("status").textContent).toBe("Transcribing…"));
  });

  it("shows a finished transcript with its engine and date", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: DONE }));
    const view = render(() => <CallRecordingCard event={recordingEvent()} />);
    const list = await view.findByRole("list", { name: "Transcript" });
    expect(list.textContent).toContain("Hi, it's Alex. Is now a good time?");
    expect(list.textContent).toContain("Speaker 2");
    expect(view.container.textContent).toContain("Scribe v3 ·");
    expect(view.queryByRole("button", { name: /Transcribe/ })).toBeNull();
  });

  it("copies the whole transcript as the card shows it, including turns not shown, and says so", async () => {
    const turns = Array.from({ length: 8 }, (_, i) => ({ speaker: `Speaker ${(i % 2) + 1}`, start: i * 10, time: `12:1${i}`, text: `Line ${i + 1} of the call.` }));
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ run: { ...DONE, turns } }));
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const view = render(() => <CallRecordingCard event={recordingEvent()} />);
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
    const view = render(() => <CallRecordingCard event={recordingEvent()} />);
    fireEvent.click(await view.findByRole("button", { name: "Copy transcript" }));
    expect((await view.findByRole("alert")).textContent).toBe("Could not copy. Select the transcript and copy it instead.");
    expect(view.getByRole("button", { name: "Copy transcript" })).toBeTruthy();
  });

  it("warns before paying again after an interrupted attempt", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({
      possiblyCharged: true,
      run: { ...DONE, status: "interrupted", turns: null, canRetry: true, error: "The service stopped while sending; ElevenLabs may have charged for it" },
    }));
    vi.mocked(requestTranscription).mockRejectedValue(new Error("What would be sent or charged has changed; check it and confirm again"));
    const view = render(() => <CallRecordingCard event={recordingEvent()} />);
    expect((await view.findByRole("alert")).textContent).toContain("may have charged");
    fireEvent.click(view.getByRole("button", { name: /Try again/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Pay to transcribe again?");
    fireEvent.click(screen.getByRole("button", { name: "Pay again" }));
    await waitFor(() => expect(requestTranscription).toHaveBeenCalledWith(1, "quote-1", true));
    await waitFor(() => expect(dialog.textContent).toContain("What would be sent or charged has changed"));
  });

  it("says why a recording cannot be transcribed, without a button", async () => {
    vi.mocked(fetchRecordingTranscript).mockResolvedValue(transcript({ unavailable: "Transcription needs the macOS service" }));
    const view = render(() => <CallRecordingCard event={recordingEvent()} />);
    await waitFor(() => expect(view.container.textContent).toContain("Transcription needs the macOS service."));
    expect(view.queryByRole("button", { name: /Transcribe/ })).toBeNull();
  });

  it("keeps the card in place while the dialog loads the balance, and refuses an estimate the plan cannot cover", async () => {
    const balance = Promise.withResolvers<Awaited<ReturnType<typeof fetchTranscriptionStatus>>>();
    vi.mocked(fetchTranscriptionStatus).mockReturnValue(balance.promise);
    const view = render(() => <CallRecordingCard event={recordingEvent()} />);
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
});
