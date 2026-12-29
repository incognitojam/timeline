import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal, type ParentProps } from "solid-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type InboxSourceInfo, InboxSourceSaveError, type InboxSourcesResponse } from "../lib/api";
import InboxSourceView from "./InboxSourceView";

const testState = vi.hoisted(() => ({
  name: "new",
  save: vi.fn(),
  navigate: vi.fn(),
  accounts: [] as string[],
}));

vi.mock("@solidjs/router", () => ({
  A: (props: ParentProps<{ href: string; class?: string; title?: string }>) => (
    <a href={props.href} class={props.class} title={props.title}>{props.children}</a>
  ),
  useParams: () => ({ name: testState.name }),
  useNavigate: () => testState.navigate,
}));

vi.mock("../lib/queries", () => ({
  useInboxSources: () => ({ get data() { return inboxData(); }, isError: false }),
  useInboxAccounts: () => ({ data: testState.accounts }),
  useSaveInboxSource: () => ({ mutateAsync: testState.save, isPending: false }),
}));

// What the query returns; a test changes it to stand for another tab's save.
const [inboxData, setInboxData] = createSignal<InboxSourcesResponse>();

const PARSERS: InboxSourcesResponse["parsers"] = [
  { name: "sms-backup-restore", label: "SMS Backup & Restore", account: "required", accountFormat: false, defaultPatterns: ["*.xml"], tokenEligible: true },
  { name: "whatsapp-backup", label: "WhatsApp encrypted backup", account: "required", accountFormat: true, defaultPatterns: ["*.crypt15"], tokenEligible: false },
  { name: "jellyfin-activity", label: "Jellyfin activity log", account: "unused", accountFormat: false, defaultPatterns: [], tokenEligible: false },
];

function source(overrides?: Partial<InboxSourceInfo>): InboxSourceInfo {
  return {
    name: "sms",
    type: "local",
    local: "sms",
    remote: null,
    parser: "sms-backup-restore",
    account: "personal",
    patterns: ["*.xml"],
    enabled: true,
    folder: "/srv/inbox/sms",
    updatedAt: "2026-12-01T00:00:00.000Z",
    sourceAccount: null,
    accountLocked: false,
    ...overrides,
  };
}

function inbox(overrides?: Partial<InboxSourcesResponse>): InboxSourcesResponse {
  return {
    imported: true,
    ignoredTomlSections: false,
    reloadError: null,
    basePath: "/srv/inbox",
    archivePath: "/srv/archive",
    watchEnabled: true,
    parsers: PARSERS,
    sources: [source()],
    ...overrides,
  };
}

function input(getByLabelText: (label: string) => HTMLElement, label: string, value: string) {
  fireEvent.input(getByLabelText(label), { target: { value } });
}

beforeEach(() => {
  testState.name = "new";
  setInboxData(inbox());
  testState.save.mockReset();
  testState.navigate.mockReset();
  testState.accounts = [];
});

describe("adding an inbox source", () => {
  it("sends the fields, with the parser's patterns, and opens the new source", async () => {
    testState.save.mockResolvedValue(source({ name: "whatsapp" }));
    const view = render(() => <InboxSourceView />);
    expect(view.getByRole("heading", { name: "Add inbox source" })).toBeInTheDocument();

    input(view.getByLabelText, "Name", "whatsapp");
    fireEvent.change(view.getByLabelText("Parser"), { target: { value: "whatsapp-backup" } });
    input(view.getByLabelText, "Account", "+447700900000");
    input(view.getByLabelText, "Folder", "whatsapp");
    fireEvent.click(view.getByRole("button", { name: "Add source" }));

    await waitFor(() => expect(testState.save).toHaveBeenCalledWith({
      name: "whatsapp",
      fields: { type: "local", local: "whatsapp", parser: "whatsapp-backup", account: "+447700900000", patterns: ["*.crypt15"], enabled: true },
    }));
    expect(testState.navigate).toHaveBeenCalledWith("/sync/inbox/whatsapp", { replace: true });
  });

  it("hides the account for a parser that doesn't use one", () => {
    const view = render(() => <InboxSourceView />);
    fireEvent.change(view.getByLabelText("Parser"), { target: { value: "jellyfin-activity" } });
    expect(view.queryByLabelText("Account")).not.toBeInTheDocument();
  });

  it("asks before importing files already in the folder, then saves with their count", async () => {
    testState.save
      .mockRejectedValueOnce(new InboxSourceSaveError("12 files", "confirmFiles", { count: 12, archivePath: "/srv/archive", deletesFromRemote: true }))
      .mockResolvedValueOnce(source({ name: "drive" }));
    const view = render(() => <InboxSourceView />);
    input(view.getByLabelText, "Name", "drive");
    input(view.getByLabelText, "Account", "personal");
    input(view.getByLabelText, "Folder", "drive");
    fireEvent.click(view.getByRole("button", { name: "Add source" }));

    const confirm = await screen.findByRole("button", { name: "Import 12 files" });
    expect(screen.getByText("12 files already in this folder will be imported and moved to /srv/archive.")).toBeInTheDocument();
    expect(screen.getByText("Each imported file is also deleted from the rclone remote.")).toBeInTheDocument();
    fireEvent.click(confirm);
    await waitFor(() => expect(testState.save).toHaveBeenLastCalledWith(expect.objectContaining({ name: "drive", confirmFiles: 12 })));
  });

  it("before a new rclone source is saved, says imported files leave the remote", async () => {
    testState.save.mockRejectedValueOnce(new InboxSourceSaveError("deleted", "confirmFiles", { count: 0, archivePath: "/srv/archive", deletesFromRemote: true }));
    const view = render(() => <InboxSourceView />);
    input(view.getByLabelText, "Name", "drive");
    fireEvent.click(view.getByRole("button", { name: "Add source" }));
    expect(await screen.findByText("Each file this source imports will be moved to /srv/archive.")).toBeInTheDocument();
    expect(screen.getByText(/deleted from the rclone remote, once it has been pulled/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(testState.save).toHaveBeenLastCalledWith(expect.objectContaining({ confirmFiles: 0 })));
  });

  it("shows a refusal about a field that isn't on screen in the save bar", async () => {
    testState.save.mockRejectedValue(new InboxSourceSaveError("Only an rclone source has a remote", "remote", null));
    const view = render(() => <InboxSourceView />);
    input(view.getByLabelText, "Name", "drive");
    fireEvent.click(view.getByRole("button", { name: "Add source" }));
    expect(await view.findByRole("alert")).toHaveTextContent("Only an rclone source has a remote");
  });

  it("shows a refusal beside the field it is about", async () => {
    testState.save.mockRejectedValue(new InboxSourceSaveError("WhatsApp account must be the owner's number", "account", null));
    const view = render(() => <InboxSourceView />);
    input(view.getByLabelText, "Name", "whatsapp");
    fireEvent.click(view.getByRole("button", { name: "Add source" }));
    expect(await view.findByRole("alert")).toHaveTextContent("WhatsApp account must be the owner's number");
  });
});

describe("editing an inbox source", () => {
  beforeEach(() => {
    testState.name = "sms";
  });

  it("fills in the stored fields, keeps the name fixed, and saves against the version it showed", async () => {
    testState.save.mockResolvedValue(source({ enabled: false }));
    const view = render(() => <InboxSourceView />);
    expect(view.getByRole("heading", { name: "sms" })).toBeInTheDocument();
    expect(view.getByRole("link", { name: "Import" })).toHaveAttribute("href", "/sync?import=sms");
    expect(view.queryByLabelText("Name")).not.toBeInTheDocument();
    expect(view.getByLabelText("Folder")).toHaveValue("sms");
    // Not the first parser in the list, which a select shows when its value is set before its options.
    expect(view.getByLabelText("Parser")).toHaveValue("sms-backup-restore");
    expect((view.getByRole("option", { name: "SMS Backup & Restore" }) as HTMLOptionElement).selected).toBe(true);
    expect(view.getByRole("button", { name: "Save changes" })).toBeDisabled();

    fireEvent.click(view.getByRole("switch", { name: "Enabled" }));
    expect(view.queryByRole("link", { name: "Import" })).not.toBeInTheDocument();
    fireEvent.click(view.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(testState.save).toHaveBeenCalledWith({
      name: "sms",
      fields: { type: "local", local: "sms", parser: "sms-backup-restore", account: "personal", patterns: ["*.xml"], enabled: false },
      expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
    }));
    expect(testState.navigate).not.toHaveBeenCalled();
  });

  it("saves against the version it was edited from, even after another tab saved", async () => {
    testState.save.mockRejectedValue(new InboxSourceSaveError("This source was changed somewhere else", "expectedUpdatedAt", null));
    const view = render(() => <InboxSourceView />);
    input(view.getByLabelText, "Account", "work");
    setInboxData(inbox({ sources: [source({ account: "home", updatedAt: "2026-12-02T00:00:00.000Z" })] }));
    expect(view.getByLabelText("Account")).toHaveValue("work");

    fireEvent.click(view.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(testState.save).toHaveBeenCalledWith(expect.objectContaining({ expectedUpdatedAt: "2026-12-01T00:00:00.000Z" })));
    expect(await view.findByRole("alert")).toHaveTextContent("changed somewhere else");

    fireEvent.click(view.getByRole("button", { name: "Discard changes" }));
    expect(view.getByLabelText("Account")).toHaveValue("home");
  });

  it("shows a carried-over folder outside the inbox, keeps it on save, and moves it only when given a name", async () => {
    const carried = source({ type: "rclone", remote: "drive:SMS", local: "/srv/data/.rclone/sms", folder: "/srv/data/.rclone/sms" });
    setInboxData(inbox({ sources: [carried] }));
    testState.save.mockResolvedValue(carried);
    const view = render(() => <InboxSourceView />);
    expect(view.getByText("/srv/data/.rclone/sms")).toBeInTheDocument();
    expect(view.getByText(/To move it, enter a/)).toBeInTheDocument();

    fireEvent.click(view.getByRole("switch", { name: "Enabled" }));
    fireEvent.click(view.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(testState.save).toHaveBeenCalledWith(expect.objectContaining({
      fields: expect.objectContaining({ type: "rclone", remote: "drive:SMS", local: "/srv/data/.rclone/sms", enabled: false }),
    })));

    // The save reloads the list; the form then shows the source as saved, still carried.
    setInboxData(inbox({ sources: [{ ...carried, enabled: false, updatedAt: "2026-12-02T00:00:00.000Z" }] }));
    expect(view.getByText(/To move it, enter a/)).toBeInTheDocument();

    input(view.getByLabelText, "Folder", "sms");
    expect(view.queryByText(/To move it, enter a/)).not.toBeInTheDocument();
    fireEvent.click(view.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(testState.save).toHaveBeenLastCalledWith(expect.objectContaining({
      fields: expect.objectContaining({ local: "sms" }),
      expectedUpdatedAt: "2026-12-02T00:00:00.000Z",
    })));
    setInboxData(inbox({ sources: [{ ...carried, enabled: false, local: "sms", folder: "/srv/inbox/sms", updatedAt: "2026-12-03T00:00:00.000Z" }] }));
    expect(view.getByLabelText("Folder")).toHaveValue("sms");
    expect(view.getByText(/A folder name; the folder is in/)).toBeInTheDocument();
  });

  it("locks the account once the source has imported a file, and says why", () => {
    setInboxData(inbox({ sources: [source({ accountLocked: true })] }));
    const view = render(() => <InboxSourceView />);
    expect(view.getByLabelText("Account")).toHaveAttribute("readonly");
    expect(view.getByText(/Locked: this source has imported files/)).toBeInTheDocument();
  });

  it("shows a bank account by its name and lets it be renamed after imports", async () => {
    const bank = source({ parser: "bank", account: "Everyday account" });
    setInboxData({ ...inbox({ sources: [bank] }), parsers: [{ name: "bank", label: "Bank statement CSV", account: "required", accountFormat: false, defaultPatterns: ["*.csv"], tokenEligible: true }] });
    const view = render(() => <InboxSourceView />);
    expect(view.getByRole("heading", { name: "Everyday account" })).toBeInTheDocument();
    input(view.getByLabelText, "Account name", "Joint account");
    fireEvent.click(view.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(testState.save).toHaveBeenLastCalledWith(expect.objectContaining({ fields: expect.objectContaining({ account: "Joint account" }) })));
  });

  it("drops a refusal once its field changes, and keeps it while other fields do", async () => {
    setInboxData(inbox({ sources: [source({ account: "Everyday account" })] }));
    testState.save.mockRejectedValueOnce(new InboxSourceSaveError('You already have an account called "Savings"', "account", null));
    const view = render(() => <InboxSourceView />);
    input(view.getByLabelText, "Account", "Savings");
    fireEvent.click(view.getByRole("button", { name: "Save changes" }));
    expect(await view.findByText(/already have an account/)).toBeInTheDocument();
    input(view.getByLabelText, "Folder", "elsewhere");
    expect(view.getByText(/already have an account/)).toBeInTheDocument();
    input(view.getByLabelText, "Account", "Savings 2");
    expect(view.queryByText(/already have an account/)).not.toBeInTheDocument();
  });

  it("doesn't bring back a corrected refusal when its field is hidden", async () => {
    setInboxData(inbox({ sources: [source({ type: "rclone", remote: "gdrive:SMS" })] }));
    testState.save.mockRejectedValueOnce(new InboxSourceSaveError("Write the remote as name:path", "remote", null));
    const view = render(() => <InboxSourceView />);
    input(view.getByLabelText, "Remote", "gdrive");
    fireEvent.click(view.getByRole("button", { name: "Save changes" }));
    expect(await view.findByText(/Write the remote/)).toBeInTheDocument();
    input(view.getByLabelText, "Remote", "gdrive:Texts");
    fireEvent.click(view.getByRole("radio", { name: "In the folder" }));
    expect(view.queryByText(/Write the remote/)).not.toBeInTheDocument();
  });

  it("keeps Advanced open while a refused pattern is corrected", async () => {
    setInboxData(inbox({ sources: [source()] }));
    testState.save.mockRejectedValueOnce(new InboxSourceSaveError("A pattern can't start with /", "patterns", null));
    const view = render(() => <InboxSourceView />);
    input(view.getByLabelText, "File patterns", "/x");
    fireEvent.click(view.getByRole("button", { name: "Save changes" }));
    expect(await view.findByText(/can't start with/)).toBeInTheDocument();
    input(view.getByLabelText, "File patterns", "x");
    expect(view.getByText("Advanced").closest("details")).toHaveAttribute("open");
  });

  it("can't be edited while the sources are still read from config.toml", () => {
    setInboxData(inbox({ imported: false, sources: [source({ updatedAt: null })] }));
    const view = render(() => <InboxSourceView />);
    expect(view.getByText(/can't be edited until/)).toBeInTheDocument();
    expect(view.getByLabelText("Folder")).toBeDisabled();
  });

  it("shows a change the service couldn't apply", () => {
    setInboxData(inbox({ reloadError: "Inbox source \"sms\" path is not a directory" }));
    const view = render(() => <InboxSourceView />);
    expect(view.getByRole("alert")).toHaveTextContent("path is not a directory");
  });

  it("says so when there is no such source", () => {
    testState.name = "missing";
    const view = render(() => <InboxSourceView />);
    expect(view.getByText(/There's no inbox source named/)).toBeInTheDocument();
  });
});
