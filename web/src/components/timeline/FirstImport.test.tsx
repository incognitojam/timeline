import { MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { afterEach, expect, test, vi } from "vitest";
import FirstImport from "./FirstImport";

afterEach(() => vi.unstubAllGlobals());

function setup(watchEnabled = true, scan = "succeeded") {
  const saved: { name: string; local: string; parser: string; account: string }[] = [];
  const uploads: { name: string; source: string | null; version: string | null }[] = [];
  const load = vi.fn(async (url: string, options?: RequestInit) => {
    const path = new URL(url, "https://example.com").pathname;
    if (path === "/api/inbox/accounts") return Response.json({ accounts: ["sync-label"] });
    if (path === "/api/inbox/sources") {
      if (options?.method === "POST") {
        const source = JSON.parse(String(options.body));
        saved.push(source);
        return Response.json({ ...source, updatedAt: "v1" });
      }
      return Response.json({ imported: true, watchEnabled, sources: [{ name: "google-timeline" }, ...saved] });
    }
    if (path === "/api/jobs") return Response.json({ jobs: [{ status: scan }] });
    if (path === "/api/inbox/upload" && options) {
      if (options.body instanceof File) {
        expect(options.method).toBe("PUT");
        const headers = new Headers(options.headers);
        expect(headers.get("X-Timeline-Filename")).toBe(encodeURIComponent(options.body.name));
        uploads.push({ name: options.body.name, source: headers.get("X-Timeline-Source"), version: headers.get("X-Timeline-Updated-At") });
      } else if (options.body instanceof FormData) {
        uploads.push({ name: (options.body.get("file") as File).name, source: String(options.body.get("source")), version: String(options.body.get("expectedUpdatedAt")) });
      }
      return Response.json({ success: true, jobId: 9 });
    }
    if (path === "/api/jobs/9") return Response.json({ job: {
      status: "succeeded", result: { filesProcessed: 1, eventsAdded: uploads.length === 1 ? 0 : 2, latestEvent: { id: 42, date: "2026-04-03" } },
    } });
    throw new Error("Unexpected request");
  });
  vi.stubGlobal("fetch", load);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter><Route path="/" component={() => <FirstImport onActive={() => {}} />} /></MemoryRouter>
    </QueryClientProvider>
  ));
  return { ...view, load, saved, uploads };
}

test("offers Sync when the watcher is off, without creating a source", async () => {
  const view = setup(false);
  fireEvent.click(await view.findByRole("button", { name: /Spotify/ }));
  expect(await view.findByRole("link", { name: "Sync" })).toHaveAttribute("href", "/sync");
  expect(view.queryByLabelText("File to upload")).toBeNull();
  expect(view.saved).toEqual([]);
});

test.each([
  ["Google Timeline", "google-timeline", "json"],
  ["SMS Backup & Restore", "sms-backup-restore", "xml"],
])("validates %s before saving, then reuses the new source on retry", async (title, parser, extension) => {
  const view = setup(true, parser === "google-timeline" ? "cancelled" : "succeeded");
  fireEvent.click(await view.findByRole("button", { name: new RegExp(title) }));
  expect(await view.findByLabelText("Account label")).toHaveValue("sync-label");
  const select = (name: string) => fireEvent.change(view.getByLabelText("File to upload"), {
    target: { files: [new File(["synthetic"], name)] },
  });
  select("wrong.zip");
  expect(view.getByRole("alert")).toHaveTextContent("Choose one non-empty");
  expect(view.getByRole("button", { name: "Import file" })).toBeDisabled();
  if (parser === "google-timeline") {
    const file = new File(["synthetic"], "Timeline.json");
    const choose = (size: number) => {
      Object.defineProperty(file, "size", { value: size, configurable: true });
      fireEvent.change(view.getByLabelText("File to upload"), { target: { files: [file] } });
    };
    choose(512 * 1024 ** 2 + 1);
    expect(view.getByRole("alert")).toHaveTextContent("512 MiB");
    choose(512 * 1024 ** 2);
    expect(view.getByRole("button", { name: "Import file" })).toBeEnabled();
  }
  select("empty." + extension.toUpperCase());
  expect(view.saved).toHaveLength(0);
  fireEvent.click(view.getByRole("button", { name: "Import file" }));
  expect(await view.findByRole("alert")).toHaveTextContent("No new events");
  expect(view.getByLabelText("Account label")).toBeDisabled();
  const name = parser === "google-timeline" ? "google-timeline-2" : parser;
  expect(view.load.mock.calls.find(([url]) => url.endsWith("/api/inbox/upload"))?.[1]?.method).toBe(parser === "google-timeline" ? "PUT" : "POST");
  expect(view.saved[0]).toMatchObject({ name, parser, account: "sync-label" });
  expect(view.saved[0].local).not.toBe(name);
  expect(view.uploads[0].name).toBe("empty." + extension);
  select("history." + extension);
  fireEvent.click(view.getByRole("button", { name: "Import file" }));
  expect(await view.findByRole("link", { name: "View 3 April 2026" })).toHaveAttribute("href", "/?date=2026-04-03#event-42");
  expect(view.saved).toHaveLength(1);
  expect(view.uploads.map(body => body.source)).toEqual([name, name]);
  expect(view.uploads[1].version).toBe("v1");
});

test("keeps the form and the chosen file when the service drops out during the upload", async () => {
  const view = setup();
  fireEvent.click(await view.findByRole("button", { name: /Google Timeline/ }));
  fireEvent.change(await view.findByLabelText("File to upload"), {
    target: { files: [new File(["synthetic"], "export.json")] },
  });
  const respond = view.load.getMockImplementation() as typeof view.load;
  let down = false;
  view.load.mockImplementation(async (url, options) => {
    if (String(url).includes("/api/inbox/upload")) down = true;
    if (down) throw new TypeError("Failed to fetch");
    return respond(url, options);
  });
  fireEvent.click(view.getByRole("button", { name: "Import file" }));
  expect(await view.findByRole("alert")).toHaveTextContent("Failed to fetch");
  expect(view.getByText("export.json")).toBeVisible();
  expect(view.queryByText(/Uploads are unavailable/)).toBeNull();
});
