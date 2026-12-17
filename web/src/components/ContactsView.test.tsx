import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Contact, ContactWithStats, UnlinkedIdentity } from "../lib/types";
import ContactsView from "./ContactsView";

const testState = vi.hoisted(() => ({
  searchParams: {} as Record<string, string | undefined>,
  navigate: vi.fn(),
  setSearchParams: vi.fn(),
  contactsQuery: {} as unknown,
  contactQuery: {} as unknown,
  contactEventsQuery: {} as unknown,
  contactSuggestionsQuery: {} as unknown,
  unlinkedQuery: {} as unknown,
  skippedQuery: {} as unknown,
  identityEventsQuery: {} as unknown,
  suggestedContactsQuery: {} as unknown,
  linkSuggestionsQuery: {} as unknown,
  createContact: vi.fn(),
  updateContact: vi.fn(),
  deleteContact: vi.fn(),
  createMemory: vi.fn(),
  deleteMemory: vi.fn(),
  linkIdentity: vi.fn(),
  batchLinkIdentities: vi.fn(),
  unlinkIdentity: vi.fn(),
  skipIdentity: vi.fn(),
  unskipIdentity: vi.fn(),
  refreshCache: vi.fn(),
  updateContactPending: false,
}));

vi.mock("@solidjs/router", async () => {
  const { createStore } = await import("solid-js/store");

  return {
    A: (props: { href: string; children?: unknown }) => props.children,
    useNavigate: () => testState.navigate,
    useLocation: () => ({ pathname: "/contacts", search: "" }),
    useIsRouting: () => () => false,
    useSearchParams: () => {
      const [params, setParams] = createStore<Record<string, string | undefined>>({
        ...testState.searchParams,
      });
      const setSearchParams = (updates: Record<string, string | number | undefined>, options?: unknown) => {
        testState.setSearchParams(updates, options);
        const normalized: Record<string, string | undefined> = {};
        for (const [key, value] of Object.entries(updates)) {
          normalized[key] = value === undefined ? undefined : String(value);
        }
        setParams(normalized);
      };

      return [params, setSearchParams] as const;
    },
  };
});

vi.mock("./Avatar", () => ({
  default: (props: { name?: string | null }) => <span>{props.name}</span>,
}));

vi.mock("../platforms/spotify/ContactSpotifySummary", () => ({
  default: () => <div>Spotify Summary</div>,
}));

vi.mock("./ContactConversations", () => ({
  default: () => <div>Conversations</div>,
}));

vi.mock("../lib/queries", () => ({
  useContacts: () => testState.contactsQuery,
  useContact: () => testState.contactQuery,
  useContactEvents: () => testState.contactEventsQuery,
  useContactSuggestions: () => testState.contactSuggestionsQuery,
  useUnlinkedIdentities: () => testState.unlinkedQuery,
  useSkippedIdentities: () => testState.skippedQuery,
  useIdentityEvents: () => testState.identityEventsQuery,
  useSuggestedContactsForIdentity: () => testState.suggestedContactsQuery,
  useLinkSuggestions: () => testState.linkSuggestionsQuery,
  usePrefetchContact: () => () => {},
  useCreateContact: () => ({ mutateAsync: testState.createContact, isPending: false }),
  useUpdateContact: () => ({ mutateAsync: testState.updateContact, isPending: testState.updateContactPending }),
  useDeleteContact: () => ({ mutateAsync: testState.deleteContact, reset: vi.fn(), error: null, isPending: false }),
  useCreateContactMemory: () => ({ mutateAsync: testState.createMemory, isPending: false }),
  useDeleteContactMemory: () => ({ mutateAsync: testState.deleteMemory, isPending: false }),
  useLinkIdentity: () => ({ mutateAsync: testState.linkIdentity, isPending: false }),
  useBatchLinkIdentities: () => ({ mutateAsync: testState.batchLinkIdentities, isPending: false }),
  useUnlinkIdentity: () => ({ mutateAsync: testState.unlinkIdentity, isPending: false }),
  useSkipIdentity: () => ({ mutateAsync: testState.skipIdentity, isPending: false }),
  useUnskipIdentity: () => ({ mutateAsync: testState.unskipIdentity, isPending: false }),
  useRefreshCache: () => ({ mutateAsync: testState.refreshCache, isPending: false }),
}));

function loadedQuery<T>(data: T, isPlaceholderData = false) {
  return {
    data,
    error: null,
    isError: false,
    isFetching: false,
    isLoading: false,
    isPending: false,
    isPlaceholderData,
  };
}

function makeContact(id: number, name: string): Contact {
  return {
    id,
    display_name: name,
    notes: "panel-only notes",
    date_of_birth: null,
    hidden: 0,
    is_self: 0,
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

function contactDetail(contact: Contact, memoryNoteCount = 0) {
  return {
    contact,
    identities: [],
    memories: [],
    avatarUrl: null,
    memoryNoteCount,
  };
}

function stubWidth(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe("ContactsView", () => {
  beforeEach(() => {
    const contact = makeContact(1, "Alice Example");

    testState.searchParams = { id: "1" };
    testState.contactsQuery = loadedQuery([makeContactListItem(contact)]);
    testState.contactQuery = loadedQuery(contactDetail(contact));
    testState.contactEventsQuery = loadedQuery({ events: [] });
    testState.contactSuggestionsQuery = loadedQuery({ suggestions: [] });
    testState.unlinkedQuery = loadedQuery([]);
    testState.skippedQuery = loadedQuery([]);
    testState.identityEventsQuery = loadedQuery({ events: [], count: 0 });
    testState.suggestedContactsQuery = loadedQuery({ suggestions: [] });
    testState.linkSuggestionsQuery = loadedQuery({ suggestions: [] });
    testState.updateContactPending = false;

    testState.updateContact.mockReset().mockResolvedValue(undefined);
    testState.deleteContact.mockResolvedValue(undefined);
    testState.refreshCache.mockResolvedValue(undefined);
    vi.stubGlobal("confirm", vi.fn(() => true));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("clears the contact panel after deleting even if the contact query still has cached data", async () => {
    const { getByRole, queryByRole } = render(() => <ContactsView />);

    expect(getByRole("button", { name: "Delete" })).toBeInTheDocument();

    fireEvent.click(getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(testState.deleteContact).toHaveBeenCalledWith({ id: 1 });
      expect(queryByRole("button", { name: "Delete" })).toBeNull();
    });
  });

  it("asks what happens to a contact's linked notes, keeping them by default", async () => {
    testState.contactQuery = loadedQuery(contactDetail({ ...makeContact(1, "Alice Example"), hidden: 1 }, 2));
    const { getByRole } = render(() => <ContactsView />);

    fireEvent.click(getByRole("button", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("2 memory notes are linked to this contact.");
    expect(dialog).not.toHaveTextContent("agents");
    expect(screen.getByRole("radio", { name: /Keep the notes, unlinked/ })).toBeChecked();
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Delete contact"));
    await waitFor(() => expect(testState.deleteContact).toHaveBeenCalledWith({ id: 1, choice: { notes: "keep", count: 2 } }));
  });

  it("deletes the linked notes when chosen", async () => {
    testState.contactQuery = loadedQuery(contactDetail(makeContact(1, "Alice Example"), 1));
    const { getByRole } = render(() => <ContactsView />);

    fireEvent.click(getByRole("button", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("1 memory note is linked to this contact.");
    fireEvent.click(screen.getByRole("radio", { name: /Delete the note too/ }));
    fireEvent.click(screen.getByText("Delete contact"));
    await waitFor(() => expect(testState.deleteContact).toHaveBeenCalledWith({ id: 1, choice: { notes: "delete", count: 1 } }));
  });

  it("asks about notes linked since the contact loaded, when the delete is refused for them", async () => {
    testState.deleteContact.mockResolvedValueOnce({ memoryNoteCount: 1 });
    const { getByRole } = render(() => <ContactsView />);

    fireEvent.click(getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("1 memory note is linked to this contact."));
    expect(testState.deleteContact).toHaveBeenCalledWith({ id: 1 });
  });

  it("asks again, with the new count, when notes were linked since the dialog opened", async () => {
    testState.contactQuery = loadedQuery(contactDetail(makeContact(1, "Alice Example"), 1));
    testState.deleteContact.mockResolvedValueOnce({ memoryNoteCount: 2 });
    const { getByRole } = render(() => <ContactsView />);

    fireEvent.click(getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(screen.getByText("Delete contact"));

    await waitFor(() => expect(dialog).toHaveTextContent("2 memory notes are linked to this contact."));
    expect(dialog).toHaveTextContent("changed since this opened");
    fireEvent.click(screen.getByText("Delete contact"));
    await waitFor(() => expect(testState.deleteContact).toHaveBeenLastCalledWith({ id: 1, choice: { notes: "keep", count: 2 } }));
  });

  it("marks a contact as self via the This is me action", async () => {
    testState.updateContact.mockResolvedValue(undefined);

    const { getByRole } = render(() => <ContactsView />);

    fireEvent.click(getByRole("button", { name: "This is me" }));

    await waitFor(() => {
      expect(testState.updateContact).toHaveBeenCalledWith({ id: 1, updates: { isSelf: true } });
    });
  });

  it("shows the You badge and unmark action for the self contact", () => {
    const contact = { ...makeContact(1, "Alice Example"), is_self: 1 };
    testState.contactsQuery = loadedQuery([makeContactListItem(contact)]);
    testState.contactQuery = loadedQuery(contactDetail(contact));

    const { getAllByText, getByRole } = render(() => <ContactsView />);

    expect(getAllByText("You")).toHaveLength(2);
    expect(getByRole("button", { name: "Not me" })).toBeInTheDocument();
    expect(getByRole("heading", { name: "Alice Example" })).toBeInTheDocument();
  });

  it("disables the self action while a contact update is pending", () => {
    testState.updateContactPending = true;

    const { getByRole } = render(() => <ContactsView />);

    expect(getByRole("button", { name: "This is me" })).toBeDisabled();
  });

  it("shows an error when marking the contact as self fails", async () => {
    testState.updateContact.mockRejectedValue(new Error("Contact update failed"));

    const { findByRole, getByRole } = render(() => <ContactsView />);
    fireEvent.click(getByRole("button", { name: "This is me" }));

    expect(await findByRole("alert")).toHaveTextContent("Contact update failed");
  });

  it("marks placeholder contact detail as stale and non-interactive while switching contacts", () => {
    testState.searchParams = { id: "2" };
    testState.contactQuery = loadedQuery({ ...contactDetail(makeContact(1, "Alice Example")), avatarUrl: "/api/contacts/1/photo" }, true);

    const { container, getByRole } = render(() => <ContactsView />);

    const stalePanel = container.querySelector(".opacity-50.pointer-events-none[aria-busy='true']");

    expect(stalePanel).not.toBeNull();
    expect(screen.queryByText("Photo history")).toBeNull();
    expect(stalePanel).toContainElement(getByRole("button", { name: "Delete" }));
    // Inert keeps keyboard users off every control of the previous contact, not just the header's.
    expect((stalePanel as HTMLElement).inert).toBe(true);
    expect(getByRole("button", { name: "Delete" })).toBeDisabled();
  });

  it("does not offer photo history for a hidden contact even if its previous URL is cached", () => {
    testState.contactQuery = loadedQuery({
      ...contactDetail({ ...makeContact(1, "Alice Example"), hidden: 1 }), avatarUrl: "/api/contacts/1/photo",
    });
    render(() => <ContactsView />);
    expect(screen.getByRole("button", { name: "Unhide" })).toBeInTheDocument();
    expect(screen.queryByText("Photo history")).toBeNull();
  });

  it("shows a listed contact's header at once and holds the rest as loading", () => {
    testState.searchParams = { id: "2" };
    const bob = makeContact(2, "Bob Example");
    testState.contactsQuery = loadedQuery([makeContactListItem(makeContact(1, "Alice Example")), makeContactListItem(bob)]);
    testState.contactQuery = loadedQuery(contactDetail(bob), true);
    testState.contactEventsQuery = { ...loadedQuery(undefined), isPending: true };

    const { getByRole, queryByText } = render(() => <ContactsView />);

    expect(getByRole("heading", { name: "Bob Example", level: 1 })).toBeInTheDocument();
    expect(document.title).toBe("Bob Example · Contacts · Timeline");
    expect(getByRole("status", { name: "Loading contact" })).toBeInTheDocument();
    // The row's fields beyond the header are not the detail: no notes, no "none".
    expect(queryByText("panel-only notes")).not.toBeInTheDocument();
    expect(queryByText("No identities yet")).not.toBeInTheDocument();
    expect(queryByText("No events found")).not.toBeInTheDocument();
    for (const name of ["Edit", "This is me", "Hide", "Delete"]) {
      expect(getByRole("button", { name })).toBeDisabled();
    }
  });

  it.each([
    { width: "phone", matches: true, replace: false },
    { width: "desktop", matches: false, replace: true },
  ])("opens a contact with replace $replace at $width width", async ({ matches, replace }) => {
    // On a phone the detail is its own screen, so back has to return to the list.
    stubWidth(matches);
    testState.searchParams = {};
    const { getByRole } = render(() => <ContactsView />);

    fireEvent.click(getByRole("button", { name: /Alice Example/ }));

    await waitFor(() => {
      expect(testState.setSearchParams).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), { replace });
    });
  });

  it("opens Quick Link Suggestions as their own screen at phone width", async () => {
    stubWidth(true);
    testState.searchParams = { view: "unlinked" };
    testState.linkSuggestionsQuery = loadedQuery({
      suggestions: [
        {
          identity: {
            identifier: "discord:example",
            platform: "discord",
            platformId: "example",
            displayName: "Alice",
            username: null,
            eventCount: 3,
            avatarUrl: null,
          },
          contact: { id: 1, displayName: "Alice Example", identityCount: 1, eventCount: 3 },
          matchedVia: "name",
        },
      ],
    });
    const { getByRole } = render(() => <ContactsView />);

    fireEvent.click(getByRole("button", { name: /Quick Link Suggestion/ }));

    expect(testState.setSearchParams).toHaveBeenCalledWith(expect.objectContaining({ suggestions: "1" }), { replace: false });
  });

  it("keeps the Skipped tab when opening a skipped identity", () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    testState.searchParams = { view: "skipped" };
    testState.skippedQuery = loadedQuery([
      {
        identifier: "discord:example",
        platform: "discord",
        platformId: "example",
        displayName: "Skipped Person",
        username: null,
        eventCount: 1,
        avatarUrl: null,
      },
    ]);
    const { getByRole } = render(() => <ContactsView />);

    fireEvent.click(getByRole("button", { name: "Skipped Person" }));

    expect(testState.setSearchParams).toHaveBeenCalledWith(
      expect.objectContaining({ view: "skipped", unlinked: "discord:example" }),
      { replace: true },
    );
  });

  it("shows platform labels while retaining stable selector values", () => {
    const identity = (platform: string): UnlinkedIdentity => ({
      identifier: `${platform}:example`,
      platform,
      platformId: "example",
      displayName: "Example",
      username: null,
      eventCount: 1,
      avatarUrl: null,
    });
    testState.searchParams = { view: "unlinked" };
    testState.unlinkedQuery = loadedQuery([
      identity("google-messages"),
      identity("amex"),
      identity("live"),
    ]);

    const { getByRole } = render(() => <ContactsView />);
    const selector = getByRole("combobox") as HTMLSelectElement;

    expect(Array.from(selector.options).map((option) => [option.value, option.textContent])).toEqual([
      ["", "All platforms"],
      ["amex", "American Express"],
      ["google-messages", "Google Messages"],
      ["live", "Microsoft Live"],
    ]);
  });
});
