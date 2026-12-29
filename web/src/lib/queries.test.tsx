import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryNote } from "@shared/memory";
import type { ConversationStats } from "./api";
import { avatarSrc } from "./contact-photos";
import { getAvatarUrl, populateCacheFromParticipants } from "./identities";
import type { Contact, ContactWithStats } from "./types";
import {
  queryKeys,
  queryOptions,
  useBatchLinkIdentities,
  useChooseTranscript,
  useContact,
  useConversationStats,
  useDeleteContact,
  useLinkIdentity,
  useMemoryNote,
  useUnlinkIdentity,
  useUpdateContact,
  useUpdateNetworkSettings,
} from "./queries";

type MembershipMutations = {
  link: ReturnType<typeof useLinkIdentity>;
  batchLink: ReturnType<typeof useBatchLinkIdentities>;
  deleteContact: ReturnType<typeof useDeleteContact>;
  unlink: ReturnType<typeof useUnlinkIdentity>;
  updateContact: ReturnType<typeof useUpdateContact>;
};

let mutations: MembershipMutations;
let queryClient: QueryClient;

function MutationHarness() {
  mutations = {
    link: useLinkIdentity(),
    batchLink: useBatchLinkIdentities(),
    deleteContact: useDeleteContact(),
    unlink: useUnlinkIdentity(),
    updateContact: useUpdateContact(),
  };
  return null;
}

const membershipQueryKeys = [
  queryKeys.dayEvents({ date: "2026-01-01" }),
  queryKeys.recordingTranscript(1),
  queryKeys.mapEventsForDay("2026-01-01"),
  queryKeys.contacts(),
  queryKeys.contact(1),
  queryKeys.contactPhotos(1, 0),
  queryKeys.contactEvents(1, { limit: 20 }),
  queryKeys.contactSpotifySummary(1),
  queryKeys.contactConversations(1),
  queryKeys.conversations({ scope: "messages" }),
  queryKeys.conversationPage({ source: "whatsapp", conversationId: "120363000000000001@g.us" }),
  queryKeys.conversationAround({ source: "whatsapp", conversationId: "120363000000000001@g.us", eventId: 1 }),
  queryKeys.personConversationPage({ key: "contact:1", limit: 30, order: "asc" }),
  queryKeys.conversationStats({ source: "discord", conversationId: "1" }),
  queryKeys.discordServerLeaderboard("900000000000000001", "all"),
  queryKeys.contactSuggestions(1),
  queryKeys.suggestedContactsForIdentity("discord:alice"),
  queryKeys.linkSuggestions(),
  queryKeys.unlinkedIdentities(),
  queryKeys.musicFriendListens(),
];

function seedMembershipQueries() {
  for (const queryKey of membershipQueryKeys) {
    const data = queryKey[0] === "unlinkedIdentities"
      ? []
      : queryKey[0] === "linkSuggestions"
        ? { suggestions: [] }
        : {};
    queryClient.setQueryData(queryKey, data);
  }
}

function expectMembershipQueriesInvalidated() {
  for (const queryKey of membershipQueryKeys) {
    const query = queryClient.getQueryCache().find({ queryKey, exact: true });
    expect(query?.state.isInvalidated).toBe(true);
  }
}

function makeContact(id: number, displayName: string, isSelf: boolean): Contact {
  return {
    id,
    display_name: displayName,
    notes: null,
    date_of_birth: null,
    hidden: 0,
    is_self: isSelf ? 1 : 0,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

function makeContactListItem(contact: Contact): ContactWithStats {
  return {
    ...contact,
    identityCount: 0,
    eventCount: 0,
    avatarUrl: null,
  };
}

describe("contact membership mutations", () => {
  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.stubGlobal("fetch", vi.fn((url: string | URL, init?: RequestInit) => {
      if (String(url).includes("batch-link")) {
        return Promise.resolve(new Response(JSON.stringify({ success: true, linked: 2, errors: [] })));
      }
      if (init?.method === "PATCH") {
        return Promise.resolve(Response.json({ contact: { id: 1 } }));
      }
      if (init?.method === "DELETE" && /\/api\/contacts\/\d+$/.test(String(url))) {
        return Promise.resolve(Response.json({ success: true }));
      }
      return Promise.resolve(Response.json({ success: true }));
    }));
    render(() => (
      <QueryClientProvider client={queryClient}>
        <MutationHarness />
      </QueryClientProvider>
    ));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    ["link", () => mutations.link.mutateAsync({ identifier: "discord:alice", contactId: 1 })],
    ["batch-link", () => mutations.batchLink.mutateAsync([
      { identifier: "discord:alice", contactId: 1 },
      { identifier: "steam:alice", contactId: 1 },
    ])],
    ["unlink", () => mutations.unlink.mutateAsync({ identifier: "discord:alice", contactId: 1 })],
  ])("invalidates every membership-derived query after %s succeeds", async (_name, mutate) => {
    seedMembershipQueries();
    const url = "/api/contacts/1/photo";
    const original = avatarSrc(url);
    populateCacheFromParticipants({
      "phone:alice": { name: "Alice", contactId: 1, avatarUrl: url, isSelf: false },
    });

    await mutate();

    expectMembershipQueriesInvalidated();
    expect(getAvatarUrl("phone:alice")).toBeNull();
    expect(avatarSrc(url)).not.toBe(original);
    expect(avatarSrc("/api/contacts/2/photo")).toBe("/api/contacts/2/photo");
  });

  it("puts back everyone that overlapping batches could not link, and nobody they did", async () => {
    const people = ["alice", "alicia", "bob", "bobby"].map((id) => ({ identifier: `discord:${id}` }));
    queryClient.setQueryData(queryKeys.unlinkedIdentities(), people);
    queryClient.setQueryData(queryKeys.linkSuggestions(), { suggestions: people.map((identity) => ({ identity })) });
    const replies = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()] as const;
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(replies[0].promise).mockReturnValueOnce(replies[1].promise));
    const refuse = (identifier: string) => Response.json({ success: false, linked: 1, errors: [{ identifier, error: "Identity not found" }] });

    const first = mutations.batchLink.mutateAsync(people.slice(0, 2).map((person) => ({ ...person, contactId: 1 })));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const second = mutations.batchLink.mutateAsync(people.slice(2).map((person) => ({ ...person, contactId: 2 })));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(queryClient.getQueryData(queryKeys.unlinkedIdentities())).toEqual([]);
    replies[0].resolve(refuse("discord:alicia"));
    await first;
    replies[1].resolve(refuse("discord:bobby"));
    await second;

    const left = [people[1], people[3]];
    expect(queryClient.getQueryData(queryKeys.unlinkedIdentities())).toEqual(left);
    expect(queryClient.getQueryData(queryKeys.linkSuggestions())).toEqual({ suggestions: left.map((identity) => ({ identity })) });
  });

  it("drops a participant's cached photo when hiding the contact", async () => {
    populateCacheFromParticipants({
      "phone:alice": { name: "Alice", contactId: 1, avatarUrl: "/api/contacts/1/photo", isSelf: false },
    });
    await mutations.updateContact.mutateAsync({ id: 1, updates: { hidden: true } });
    expect(getAvatarUrl("phone:alice")).toBeNull();
  });

  it("cancels an in-flight conversation page before it can repopulate an unlinked photo", async () => {
    const response = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockReturnValueOnce(response.promise);
    const pending = queryClient.fetchQuery(queryOptions.conversationPage({ source: "discord", conversationId: "1" }))
      .then(page => populateCacheFromParticipants(page.participants), () => undefined);
    await mutations.unlink.mutateAsync({ identifier: "discord:alice", contactId: 1 });
    response.resolve(Response.json({ participants: {
      "discord:alice": { name: "Alice", contactId: 1, avatarUrl: "/api/contacts/1/photo", isSelf: false },
    } }));
    await pending;
    expect(getAvatarUrl("discord:alice")).toBeNull();
  });

  it.each([
    ["rename", () => mutations.updateContact.mutateAsync({
      id: 1,
      updates: { displayName: "Alice Example" },
    })],
    ["delete", () => mutations.deleteContact.mutateAsync({ id: 1 })],
  ])("invalidates cached friend display names after a contact %s", async (_name, mutate) => {
    const queryKey = queryKeys.musicFriendListens();
    queryClient.setQueryData(queryKey, { friends: [] });

    await mutate();

    const query = queryClient.getQueryCache().find({ queryKey, exact: true });
    expect(query?.state.isInvalidated).toBe(true);
  });

  it("optimistically moves the self flag across all cached contacts", async () => {
    const dayKey = queryKeys.dayEvents({ date: "2026-01-01" });
    queryClient.setQueryData(dayKey, {});
    queryClient.setQueryData(queryKeys.recordingTranscript(1), { run: null });
    const alice = makeContact(1, "Alice", true);
    const bob = makeContact(2, "Bob", false);
    queryClient.setQueryData(queryKeys.contacts(), [
      makeContactListItem(alice),
      makeContactListItem(bob),
    ]);
    queryClient.setQueryData(queryKeys.contact(1), {
      contact: alice,
      identities: [],
      memories: [],
      avatarUrl: null,
    });
    queryClient.setQueryData(queryKeys.contact(2), {
      contact: bob,
      identities: [],
      memories: [],
      avatarUrl: null,
    });

    let resolvePatch: ((response: Response) => void) | undefined;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    })));

    const mutation = mutations.updateContact.mutateAsync({ id: 2, updates: { isSelf: true } });

    await waitFor(() => {
      const contacts = queryClient.getQueryData<ContactWithStats[]>(queryKeys.contacts());
      expect(contacts?.filter((contact) => contact.is_self).map((contact) => contact.id)).toEqual([2]);
      expect(queryClient.getQueryData<{ contact: Contact }>(queryKeys.contact(1))?.contact.is_self).toBe(0);
      expect(queryClient.getQueryData<{ contact: Contact }>(queryKeys.contact(2))?.contact.is_self).toBe(1);
    });

    if (!resolvePatch) throw new Error("PATCH request did not start");
    resolvePatch(Response.json({ contact: { ...bob, is_self: 1 } }));
    await mutation;
    expect(queryClient.getQueryState(dayKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(queryKeys.recordingTranscript(1))?.isInvalidated).toBe(true);
  });
});

it("keeps a saved network list when an earlier refresh finishes late", async () => {
  const client = new QueryClient();
  const key = queryKeys.networkSettings();
  const old = { blockedNetworks: ["Old"] };
  const saved = { blockedNetworks: ["New"] };
  client.setQueryData(key, old);
  const refresh = Promise.withResolvers<Response>();
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockReturnValueOnce(refresh.promise)
    .mockResolvedValueOnce(Response.json(saved));
  let update: ReturnType<typeof useUpdateNetworkSettings>;
  function Harness() {
    update = useUpdateNetworkSettings();
    return null;
  }
  try {
    render(() => <QueryClientProvider client={client}><Harness /></QueryClientProvider>);
    const pending = client.prefetchQuery(queryOptions.networkSettings());
    await update!.mutateAsync(saved);
    refresh.resolve(Response.json(old));
    await pending;
    expect(client.getQueryData(key)).toEqual(saved);
  } finally {
    fetch.mockRestore();
  }
});

it("refreshes first transcription suggestions when choosing another version without expiring finished transcripts", async () => {
  const client = new QueryClient();
  const chosen = { run: { id: 2 } };
  client.setQueryData(queryKeys.recordingTranscript(1), { run: { id: 1 } });
  client.setQueryData(queryKeys.recordingTranscript(2), { run: null });
  client.setQueryData(queryKeys.recordingTranscript(3), { run: { id: 3 } });
  const response = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(chosen));
  let choose: ReturnType<typeof useChooseTranscript>;
  function Harness() {
    choose = useChooseTranscript();
    return null;
  }
  try {
    render(() => <QueryClientProvider client={client}><Harness /></QueryClientProvider>);
    await choose!.mutateAsync({ eventId: 1, currentRunId: 1, runId: 2, newVersion: null });
    expect(client.getQueryData(queryKeys.recordingTranscript(1))).toEqual(chosen);
    expect(client.getQueryState(queryKeys.recordingTranscript(1))?.isInvalidated).toBe(false);
    expect(client.getQueryState(queryKeys.recordingTranscript(2))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.recordingTranscript(3))?.isInvalidated).toBe(false);
  } finally {
    response.mockRestore();
  }
});

function conversationStats(totalMessages: number): ConversationStats {
  return {
    totalMessages,
    firstMessage: null,
    lastMessage: null,
    firstEventId: null,
    lastEventId: null,
    participants: [],
    attachmentCount: 0,
    activityByMonth: [],
    titles: [],
    tokenUsage: null,
  };
}

describe("conversation stats query", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("cancels obsolete requests when the conversation key changes", async () => {
    const [conversationId, setConversationId] = createSignal("conversation-a");
    let resolveFirst: ((response: Response) => void) | undefined;
    let firstSignal: AbortSignal | null = null;
    let statsQuery: ReturnType<typeof useConversationStats> | undefined;

    vi.stubGlobal("fetch", vi.fn((url: string | URL, init?: RequestInit) => {
      if (String(url).includes("conversation-a")) {
        firstSignal = init?.signal ?? null;
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(Response.json(conversationStats(22)));
    }));

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    function StatsHarness() {
      statsQuery = useConversationStats(() => ({
        conversationId: conversationId(),
        source: "discord",
      }));
      return null;
    }
    render(() => (
      <QueryClientProvider client={client}>
        <StatsHarness />
      </QueryClientProvider>
    ));

    await waitFor(() => expect(firstSignal).not.toBeNull());
    setConversationId("conversation-b");

    await waitFor(() => expect(firstSignal?.aborted).toBe(true));
    await waitFor(() => expect(statsQuery?.data?.totalMessages).toBe(22));

    resolveFirst?.(Response.json(conversationStats(11)));
    await Promise.resolve();

    expect(statsQuery?.data?.totalMessages).toBe(22);
  });
});

describe("memory note query", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the note as the cached index lists it until the note itself arrives, without caching it as the note", async () => {
    const listed: MemoryNote = {
      id: 7, project: "garden-app", name: "watering", kind: "topic", title: "Watering", summary: "Listed summary",
      details: "", contact_id: null, created_at: "2026-11-01T10:00:00.000Z", updated_at: "2026-11-20T10:00:00.000Z",
    };
    let respond: (response: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; })));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.memoryIndex(), {
      account: [],
      projects: [{ key: "garden-app", useAccountMemory: true, notes: [listed] }],
      deleted: [],
    });
    let note: ReturnType<typeof useMemoryNote> | undefined;
    function NoteHarness() {
      note = useMemoryNote(() => ({ project: "garden-app", name: "watering" }));
      return null;
    }
    render(() => (
      <QueryClientProvider client={client}>
        <NoteHarness />
      </QueryClientProvider>
    ));

    expect(note?.data?.title).toBe("Watering");
    expect(note?.isPlaceholderData).toBe(true);
    expect(client.getQueryData(queryKeys.memoryNote("garden-app", "watering"))).toBeUndefined();

    respond(Response.json({ note: { ...listed, summary: "Saved summary" } }));
    await waitFor(() => expect(note?.isPlaceholderData).toBe(false));
    expect(note?.data?.summary).toBe("Saved summary");
  });
});

describe("contact detail placeholder", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const listed = (id: number, name: string, hidden = 0): ContactWithStats => ({
    id, display_name: name, notes: "row notes", date_of_birth: null, hidden, is_self: 0,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    identityCount: 3, eventCount: 120, avatarUrl: "https://example.com/a.png",
  });

  function renderContact(client: QueryClient, id: number, includeHidden: boolean) {
    let query: ReturnType<typeof useContact> | undefined;
    render(() => (
      <QueryClientProvider client={client}>
        {(() => {
          query = useContact(() => id, () => ({ includeHidden }));
          return null;
        })()}
      </QueryClientProvider>
    ));
    if (!query) throw new Error("hook did not run");
    return query;
  }

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  });

  it("stands in the shown list's row, without identities, memories or counts", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.contacts({ includeHidden: false }), [listed(2, "Bob Example")]);

    const query = renderContact(client, 2, false);
    expect(query.isPlaceholderData).toBe(true);
    expect(query.data).toEqual({
      contact: expect.objectContaining({ id: 2, display_name: "Bob Example" }),
      avatarUrl: "https://example.com/a.png",
      identities: [],
      memories: [],
      memoryNoteCount: 0,
    });
    expect(query.data?.contact).not.toHaveProperty("eventCount");
    expect(client.getQueryData(queryKeys.contact(2))).toBeUndefined();
  });

  it("uses only the list the page shows, so a hidden contact needs hidden contacts listed", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.contacts({ includeHidden: true }), [listed(3, "Hidden Example", 1)]);

    expect(renderContact(client, 3, false).data).toBeUndefined();
    cleanup();
    expect(renderContact(client, 3, true).data?.contact.display_name).toBe("Hidden Example");
  });

  it("skips a list invalidated since it loaded", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.contacts({ includeHidden: false }), [listed(2, "Bob Example")]);
    // Hiding a contact invalidates every query.
    await client.invalidateQueries();

    expect(renderContact(client, 2, false).data).toBeUndefined();
  });
});
