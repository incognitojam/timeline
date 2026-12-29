import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type InboxSourceConfig, loadConfig, type ServiceConfig } from "../config";
import { deleteSyncState, getAppStateDb, getSyncState, setSyncState } from "../db/app-state";
import { getDb } from "../db/schema";
import { getInboxSourceRow, inboxSourcesImported } from "../inbox/sources-store";
import { enqueueJob } from "../jobs/store";
import { importStatement } from "../platforms/bank/parser";
import { readStatement } from "../platforms/bank/read";
import { app } from "./index";
import { setInboxConfigChangedNotifier } from "./service-control";
import { getStartupConfig, setServiceComponents } from "./status";

const dir = mkdtempSync(join(tmpdir(), "inbox-sources-"));
const base = join(dir, "inbox");
const archive = join(dir, "archive");
const JSON_HEADERS = { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" };
let notified = 0;
const previousConfig = getStartupConfig();
let config: ServiceConfig;

beforeAll(async () => {
  mkdirSync(base);
  config = await loadConfig();
  config.inbox = { ...config.inbox, base_path: base, archive_path: archive, sources: {} };
  setServiceComponents({ config });
  setInboxConfigChangedNotifier(() => notified++);
  expect(inboxSourcesImported(getAppStateDb())).toBe(true);
});

afterEach(() => {
  const db = getAppStateDb();
  for (const { name } of db.query<{ name: string }, []>("SELECT name FROM inbox_sources WHERE name LIKE 'ui-%'").all()) {
    rmSync(join(base, name), { recursive: true, force: true });
    db.run("DELETE FROM inbox_sources WHERE name = ?", [name]);
    db.run("DELETE FROM processed_files WHERE source = ?", [name]);
  }
});

afterAll(() => {
  setServiceComponents({ config: previousConfig });
  setInboxConfigChangedNotifier(() => {});
  rmSync(dir, { recursive: true, force: true });
});

function create(body: Record<string, unknown>, headers: Record<string, string> = JSON_HEADERS) {
  return app.request("/api/inbox/sources", { method: "POST", headers, body: JSON.stringify(body) });
}

function patch(name: string, body: Record<string, unknown>, headers: Record<string, string> = JSON_HEADERS) {
  return app.request(`/api/inbox/sources/${name}`, { method: "PATCH", headers, body: JSON.stringify(body) });
}

const sms = { name: "ui-sms", type: "local", local: "ui-sms", parser: "sms-backup-restore", account: "personal" };

async function refusal(response: Response | Promise<Response>) {
  const res = await response;
  return { status: res.status, ...(await res.json()) as { error: string; field?: string } };
}

test("guided uploads check the saved source version, archive and Spotify package before publishing", async () => {
  const name = "ui-history";
  const source = { ...sms, name, local: name, parser: "spotify-history" };
  const { updatedAt } = await (await create(source)).json();
  const upload = (file: File) => {
    const body = new FormData();
    body.append("file", file);
    body.append("source", name);
    body.append("expectedUpdatedAt", updatedAt);
    return app.request("/api/inbox/upload", { method: "POST", body });
  };
  setServiceComponents({ watcherEnabled: true });
  try {
    const file = "history.zip";
    await Bun.write(join(dir, "StreamingHistory0.json"), "[]");
    await Bun.$`zip -q account.zip StreamingHistory0.json`.cwd(dir);
    const data = async (zip: string) => new File([await Bun.file(join(dir, zip)).arrayBuffer()], file);
    expect((await upload(await data("account.zip"))).status).toBe(400);
    expect(readdirSync(join(base, name))).toEqual([]);

    const entry = "Spotify Extended Streaming History/Streaming_History_Audio_0.json";
    await Bun.write(join(dir, entry), "[]");
    await Bun.$`zip -q extended.zip ${entry}`.cwd(dir);
    const history = await data("extended.zip");
    await Bun.write(join(archive, name, file), "original");
    const conflict = await upload(history);
    expect(conflict.status).toBe(409);
    expect(readFileSync(join(archive, name, file), "utf8")).toBe("original");
    expect(readdirSync(join(base, name))).toEqual([]);
    expect((await patch(name, { ...source, name: undefined, account: "other", expectedUpdatedAt: updatedAt })).status).toBe(200);
    const stale = await upload(new File([history], "renamed.zip"));
    expect(stale.status).toBe(409);
    expect((await stale.json()).message).toContain("source changed");
    expect(readdirSync(join(base, name))).toEqual([]);
  } finally {
    setServiceComponents({ watcherEnabled: false });
  }
});

test("a bank account is stored under its source's name and can be called anything no other account is", async () => {
  const bank = { name: "ui-bank", type: "local", local: "ui-bank", parser: "bank", account: "Everyday account" };
  expect(await (await create(bank)).json()).toMatchObject({ account: "Everyday account", sourceAccount: "ui-bank" });
  expect(getInboxSourceRow(getAppStateDb(), "ui-bank")?.config).toMatchObject({ account: "ui-bank", accountName: "Everyday account" });
  expect(await refusal(create({ ...bank, name: "ui-bank-2", local: "ui-bank-2", account: "everyday ACCOUNT" }))).toMatchObject({ status: 409, field: "account" });
  // Nor one it would be confused with: another account's stored name, or the same text written differently.
  for (const account of ["UI-BANK", "Everyday\u00a0account", "Every\u200bday  account", "Everyday \u200b account", "Every\u034fday account", "Everyday\ufe0f account"]) {
    expect(await refusal(create({ ...bank, name: "ui-bank-2", local: "ui-bank-2", account }))).toMatchObject({ status: 409, field: "account" });
  }
  expect(await refusal(create({ ...bank, name: "ui-bank-2", local: "ui-bank-2", account: "x".repeat(61) }))).toMatchObject({ status: 400, field: "account" });
  expect(await (await create({ ...bank, name: "ui-bank-2", local: "ui-bank-2", account: "Two\nlines" })).json()).toMatchObject({ account: "Two lines" });

  getAppStateDb().run("INSERT INTO processed_files (source, file_path, file_hash, file_size) VALUES ('ui-bank', 'x.csv', 'hash', 1)");
  const updatedAt = getInboxSourceRow(getAppStateDb(), "ui-bank")?.updatedAt;
  expect(await refusal(patch("ui-bank", { ...bank, name: undefined, parser: "amex", expectedUpdatedAt: updatedAt }))).toMatchObject({ status: 409, field: "parser" });
});

describe("renaming a bank account", () => {
  const HEADER = "Date,Description,Amount";
  const statement = `${HEADER}\n2026-01-15,Coffee,-3.20\n2026-01-15,Coffee,-3.20\n2026-01-16,Pay,100.00`;
  const { layout } = readStatement(new TextEncoder().encode(statement), null);
  const bank = (n: string, account: string) => ({ name: `ui-bank-${n}`, type: "local", local: `ui-bank-${n}`, parser: "bank", account });
  const db = getDb();
  const events = () => db.query("SELECT * FROM events ORDER BY id").all();
  const row = (name: string) => getInboxSourceRow(getAppStateDb(), name);

  async function importInto(name: string, text: string) {
    const path = join(dir, `${name}.csv`);
    writeFileSync(path, text);
    const account = row(name)?.config.account;
    if (!account) throw new Error(`No account for ${name}`);
    return importStatement(db, path, account, { layout }, "UTC");
  }

  async function rename(name: string, account: string, overrides: Record<string, unknown> = {}) {
    const current = row(name);
    if (!current) throw new Error(`No source ${name}`);
    return patch(name, { ...bank(name.replace("ui-bank-", ""), account), name: undefined, patterns: ["*.csv", "*.pdf"], expectedUpdatedAt: current.updatedAt, ...overrides });
  }

  afterEach(() => db.run("DELETE FROM events WHERE source = 'bank' OR title = 'Someone else''s'"));
  afterAll(() => db.close());

  test("changes only that account's name, after imports and during one, and an old file still finds its transactions", async () => {
    await create(bank("a", "Everyday account"));
    await create(bank("b", "Savings"));
    for (const [name, text] of [["ui-bank-a", statement], ["ui-bank-b", statement.replaceAll("2026-01", "2026-02")]] as const) {
      expect(await importInto(name, text)).toMatchObject({ added: 3 });
      getAppStateDb().run("INSERT INTO processed_files (source, file_path, file_hash, file_size) VALUES (?, 'x.csv', 'hash', 1)", [name]);
    }
    db.run("INSERT INTO events (source, source_id, source_account, type, timestamp, title, raw_data) VALUES ('manual', 'n1', 'Everyday account', 'note', '2026-01-15T00:00:00Z', 'Someone else''s', '{}')");
    getAppStateDb().run("UPDATE inbox_sources SET config = json_set(config, '$.statement', json(?)) WHERE name = 'ui-bank-a'", [JSON.stringify({ layout })]);
    const before = { events: events(), other: row("ui-bank-b"), source: row("ui-bank-a") };
    const job = enqueueJob({ kind: "inbox-process", source: "ui-bank-a", trigger: "upload" });
    getAppStateDb().run("UPDATE jobs SET status = 'running' WHERE id = ?", [job.jobId]);
    try {
      const renamed = await rename("ui-bank-a", "Joint account");
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({ account: "Joint account", sourceAccount: "ui-bank-a", accountLocked: false, folder: join(base, "ui-bank-a") });
    } finally {
      getAppStateDb().run("DELETE FROM jobs WHERE id = ?", [job.jobId]);
    }
    expect(events()).toEqual(before.events);
    expect(row("ui-bank-b")).toEqual(before.other);
    expect(row("ui-bank-a")?.config).toEqual({ ...before.source?.config, accountName: "Joint account" } as InboxSourceConfig);
    expect(await importInto("ui-bank-a", statement)).toMatchObject({ added: 0, corrected: 0 });
    expect(await importInto("ui-bank-a", `${HEADER}\n2026-01-16,Pay,100.00\n2026-01-17,Shop,-1.00`)).toMatchObject({ added: 1 });
  });

  test("refuses another account's name and leaves both as they were, then frees the old name", async () => {
    await create(bank("a", "Everyday account"));
    await create(bank("b", "Savings"));
    const before = [row("ui-bank-a"), row("ui-bank-b")];
    for (const taken of ["Savings", " savings "]) expect(await refusal(rename("ui-bank-a", taken))).toMatchObject({ status: 409, field: "account" });
    expect(await refusal(rename("ui-bank-a", " "))).toMatchObject({ status: 400, field: "account" });
    expect([row("ui-bank-a"), row("ui-bank-b")]).toEqual(before);
    expect((await rename("ui-bank-a", "EVERYDAY account")).status).toBe(200);
    expect((await rename("ui-bank-a", "Joint account")).status).toBe(200);
    expect(await (await create(bank("c", "Everyday account"))).json()).toMatchObject({ account: "Everyday account", sourceAccount: "ui-bank-c" });
  });

  test("refuses a rename made from an older copy of the account", async () => {
    await create(bank("a", "Everyday account"));
    const stale = row("ui-bank-a")?.updatedAt;
    await rename("ui-bank-a", "Joint account");
    expect((await rename("ui-bank-a", "Holiday fund", { expectedUpdatedAt: stale })).status).toBe(409);
    expect(row("ui-bank-a")?.config.accountName).toBe("Joint account");
  });
});

describe("adding a source", () => {
  test("a folder name becomes a folder in the inbox, the parser's patterns apply, and the watcher is told", async () => {
    const before = notified;
    const res = await create(sms);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      name: "ui-sms", folder: join(base, "ui-sms"), patterns: ["*.xml"], enabled: true, accountLocked: false,
    });
    expect(notified).toBe(before + 1);
    const listed = await (await app.request("/api/inbox/sources")).json();
    expect(listed.sources.map((source: { name: string }) => source.name)).toContain("ui-sms");
    expect(listed).toMatchObject({ imported: true, basePath: base, archivePath: archive });
  });

  test("each parser's account rule is enforced", async () => {
    const whatsapp = { name: "ui-whatsapp", type: "local", local: "ui-whatsapp", parser: "whatsapp-backup" };
    expect(await refusal(create({ ...whatsapp, account: "personal" }))).toMatchObject({ status: 400, field: "account" });
    expect(await refusal(create({ ...whatsapp, account: "" }))).toMatchObject({ status: 400, field: "account" });
    const ok = await create({ ...whatsapp, account: " +447700900000 " });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({ account: "+447700900000", patterns: ["*.crypt15"] });
    expect(await refusal(create({ name: "ui-jellyfin", type: "local", local: "ui-jellyfin", parser: "jellyfin-activity", account: "x" })))
      .toMatchObject({ status: 400, field: "account" });
    expect(await refusal(create({ ...sms, name: "ui-unknown", local: "ui-unknown", parser: "nope" }))).toMatchObject({ status: 400, field: "parser" });
  });

  test("names must be new, well formed and not reserved", async () => {
    expect((await create(sms)).status).toBe(201);
    expect(await refusal(create({ ...sms, local: "elsewhere" }))).toMatchObject({ status: 409, field: "name" });
    expect(await refusal(create({ ...sms, name: "UI Bad" }))).toMatchObject({ status: 400, field: "name" });
    expect(await refusal(create({ ...sms, name: "new" }))).toMatchObject({ status: 400, field: "name" });
  });

  test("a folder is only ever a folder name in the inbox", async () => {
    mkdirSync(join(dir, "elsewhere"), { recursive: true });
    symlinkSync(join(dir, "elsewhere"), join(base, "ui-link"));
    symlinkSync(base, join(base, "ui-loop"));
    symlinkSync(join(dir, "not-yet"), join(base, "ui-dangling"));
    writeFileSync(join(base, "ui-file"), "x");
    const folders = [
      `${homedir()}/`, "~/exports", base, join(base, "ui-absolute"), archive, dirname(config.database.path),
      "../outside", "a/b", "a/../b", "..", ".hidden", "ui-folder ", "ui-link", "ui-loop", "ui-dangling", "ui-file",
    ];
    for (const local of folders) {
      expect({ local, ...(await refusal(create({ ...sms, local }))) }).toMatchObject({ local, status: 400, field: "local" });
    }
  });

  test("a folder name can't be another source's folder, or the archive when that sits in the inbox", async () => {
    expect((await create(sms)).status).toBe(201);
    for (const local of ["ui-sms", "UI-SMS"]) {
      expect(await refusal(create({ ...sms, name: "ui-other", local }))).toMatchObject({ status: 400, field: "local" });
    }
    config.inbox.archive_path = join(base, "ui-archive");
    try {
      expect(await refusal(create({ ...sms, name: "ui-other", local: "ui-archive" }))).toMatchObject({ status: 400, field: "local" });
    } finally {
      config.inbox.archive_path = archive;
    }
  });

  test("an rclone source follows the same rule, and asks before deleting what it imports from the remote", async () => {
    const rclone = { ...sms, name: "ui-pull", type: "rclone", remote: "drive:Exports" };
    expect(await refusal(create({ ...rclone, local: join(homedir(), "Pulled") }))).toMatchObject({ status: 400, field: "local" });
    expect(await refusal(create({ ...rclone, local: "ui-pull" }))).toMatchObject({ status: 409, field: "confirmFiles", count: 0, deletesFromRemote: true });
    expect((await create({ ...rclone, local: "ui-pull", confirmFiles: 0 })).status).toBe(201);
    expect(await refusal(create({ ...rclone, name: "ui-dash", local: "ui-dash", remote: "--config=x:y" }))).toMatchObject({ status: 400, field: "remote" });
  });

  test("two saves at once can't claim the same folder", async () => {
    const [first, second] = await Promise.all([create(sms), create({ ...sms, name: "ui-twin" })]);
    expect([first.status, second.status].sort()).toEqual([201, 400]);
  });

  test("files already in the folder need their count confirmed", async () => {
    const folder = join(base, "ui-full");
    mkdirSync(folder);
    for (const name of ["a.xml", "b.xml", "notes.txt", ".hidden.xml"]) writeFileSync(join(folder, name), "<smses/>");
    const body = { ...sms, name: "ui-full", local: "ui-full" };
    expect(await refusal(create(body))).toMatchObject({ status: 409, field: "confirmFiles", count: 2, deletesFromRemote: false });
    expect(await refusal(create({ ...body, confirmFiles: 1 }))).toMatchObject({ status: 409, count: 2 });
    expect((await create({ ...body, confirmFiles: 2 })).status).toBe(201);
  });
});

describe("editing a source", () => {
  async function stored() {
    const res = await create(sms);
    expect(res.status).toBe(201);
    return (await res.json()) as { updatedAt: string };
  }

  test("a change saves with the version it was made from, and the watcher is told", async () => {
    const { updatedAt } = await stored();
    const before = notified;
    const res = await patch("ui-sms", { ...sms, account: "work", expectedUpdatedAt: updatedAt });
    expect(res.status).toBe(200);
    const saved = await res.json();
    expect(saved.account).toBe("work");
    expect(saved.updatedAt).not.toBe(updatedAt);
    expect(notified).toBe(before + 1);
    expect(await refusal(patch("ui-sms", { ...sms, account: "home", expectedUpdatedAt: updatedAt })))
      .toMatchObject({ status: 409, field: "expectedUpdatedAt" });
  });

  test("a save advances the version even when the clock has not caught up", async () => {
    await stored();
    const expectedUpdatedAt = "2099-03-01T23:59:59.999Z";
    getAppStateDb().run("UPDATE inbox_sources SET updated_at = ? WHERE name = 'ui-sms'", [expectedUpdatedAt]);
    const save = () => patch("ui-sms", { ...sms, account: "work", expectedUpdatedAt });
    const res = await save();
    expect(res.status).toBe(200);
    expect((await res.json()).updatedAt).toBe("2099-03-02T00:00:00.000Z");
    expect(await refusal(save())).toMatchObject({ status: 409, field: "expectedUpdatedAt" });
  });

  test("the name is fixed", async () => {
    const { updatedAt } = await stored();
    expect(await refusal(patch("ui-sms", { ...sms, name: "ui-renamed", expectedUpdatedAt: updatedAt })))
      .toMatchObject({ status: 400, field: "name" });
    expect((await patch("ui-missing", { ...sms, name: undefined, expectedUpdatedAt: updatedAt })).status).toBe(404);
  });

  test("a queued first Claude import keeps its destination until processing completes", async () => {
    const source = { ...sms, name: "ui-claude", local: "ui-claude", parser: "claude" };
    const { updatedAt } = await (await create(source)).json();
    const { jobId } = enqueueJob({ kind: "inbox-process", source: source.name, dedupeKey: "inbox-process:ui-claude" });
    try {
      const result = await refusal(patch(source.name, { ...source, account: "other", expectedUpdatedAt: updatedAt }));
      expect(result.status).toBe(409);
      expect(result.error).toContain("Wait for the Claude import");
    } finally {
      getAppStateDb().run("DELETE FROM jobs WHERE id = ?", [jobId]);
    }
  });

  test("a queued first upload keeps its folder, parser and account", async () => {
    const { updatedAt } = await stored();
    const { jobId } = enqueueJob({ kind: "inbox-process", source: sms.name, dedupeKey: "inbox-process:ui-sms" });
    try {
      for (const change of [{ account: "other" }, { local: "elsewhere" }, { parser: "google-timeline" }]) {
        const result = await refusal(patch(sms.name, { ...sms, ...change, expectedUpdatedAt: updatedAt }));
        expect(result.status).toBe(409);
        expect(result.error).toContain("Wait for the import");
      }
    } finally {
      getAppStateDb().run("DELETE FROM jobs WHERE id = ?", [jobId]);
    }
  });

  test("the account is locked once a file has been imported, but other fields still change", async () => {
    const { updatedAt } = await stored();
    getAppStateDb().run("INSERT INTO processed_files (source, file_path, file_hash, file_size) VALUES ('ui-sms', '/x.xml', 'hash', 1)");
    const listed = await (await app.request("/api/inbox/sources")).json();
    expect(listed.sources.find((source: { name: string }) => source.name === "ui-sms")).toMatchObject({ accountLocked: true });
    expect(await refusal(patch("ui-sms", { ...sms, account: "work", expectedUpdatedAt: updatedAt })))
      .toMatchObject({ status: 409, field: "account" });
    const off = await patch("ui-sms", { ...sms, account: " personal ", enabled: false, expectedUpdatedAt: updatedAt });
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ enabled: false, account: "personal" });
  });

  test("the account can't change while a file is being imported", async () => {
    const { updatedAt } = await stored();
    const db = getAppStateDb();
    db.run("INSERT INTO jobs (kind, source, status, trigger) VALUES ('inbox-process', 'ui-sms', 'running', 'manual')");
    try {
      expect(await refusal(patch("ui-sms", { ...sms, account: "work", expectedUpdatedAt: updatedAt })))
        .toMatchObject({ status: 409, field: "account" });
    } finally {
      db.run("DELETE FROM jobs WHERE source = 'ui-sms'");
    }
  });

  test("turning a source on with files waiting asks for the count", async () => {
    const { updatedAt } = await stored();
    const off = await (await patch("ui-sms", { ...sms, enabled: false, expectedUpdatedAt: updatedAt })).json();
    mkdirSync(join(base, "ui-sms"), { recursive: true });
    writeFileSync(join(base, "ui-sms", "c.xml"), "<smses/>");
    expect(await refusal(patch("ui-sms", { ...sms, enabled: true, expectedUpdatedAt: off.updatedAt })))
      .toMatchObject({ status: 409, field: "confirmFiles", count: 1 });
    expect((await patch("ui-sms", { ...sms, enabled: true, confirmFiles: 1, expectedUpdatedAt: off.updatedAt })).status).toBe(200);
  });

  test("a legacy source with an account its parser ignores can still be turned off", async () => {
    const legacy = { type: "local", local: join(base, "ui-jellyfin"), parser: "jellyfin-activity", account: "home" };
    mkdirSync(legacy.local);
    const db = getAppStateDb();
    db.run("INSERT INTO inbox_sources (name, config) VALUES ('ui-jellyfin', ?)", [JSON.stringify(legacy)]);
    db.run("INSERT INTO processed_files (source, file_path, file_hash, file_size) VALUES ('ui-jellyfin', '/x.jsonl', 'hash', 1)");
    const { sources } = await (await app.request("/api/inbox/sources")).json();
    const { updatedAt } = sources.find((source: { name: string }) => source.name === "ui-jellyfin");
    // The form leaves out an account the parser doesn't use.
    const { account: _, ...fields } = legacy;
    const res = await patch("ui-jellyfin", { ...fields, enabled: false, expectedUpdatedAt: updatedAt });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: false, account: "home" });
  });

  test("the list still loads while config.toml doesn't parse", async () => {
    const path = process.env.TIMELINE_CONFIG ?? "";
    const before = await Bun.file(path).text();
    writeFileSync(path, "[inbox\nbroken = ");
    try {
      const res = await app.request("/api/inbox/sources");
      expect(res.status).toBe(200);
      expect((await res.json()).ignoredTomlSections).toBe(false);
    } finally {
      writeFileSync(path, before);
    }
  });

  test("a carried-over rclone source outside the inbox keeps its folder until the folder is changed", async () => {
    // As in config.toml before the move: a hidden folder under Timeline's data folder.
    const hidden = join(dirname(config.database.path), ".rclone", "sms");
    mkdirSync(hidden, { recursive: true });
    const legacy = { type: "rclone", remote: "drive:SMS", local: hidden, parser: "sms-backup-restore", account: "personal", patterns: ["*.xml"] };
    const db = getAppStateDb();
    db.run("INSERT INTO inbox_sources (name, config) VALUES ('ui-carried', ?)", [JSON.stringify(legacy)]);
    db.run("INSERT INTO processed_files (source, file_path, file_hash, file_size) VALUES ('ui-carried', '/x.xml', 'hash', 1)");
    const version = async () => {
      const { sources } = await (await app.request("/api/inbox/sources")).json();
      return sources.find((source: { name: string }) => source.name === "ui-carried");
    };
    try {
      expect(await version()).toMatchObject({ local: hidden, folder: hidden, type: "rclone", enabled: true });

      // Off and on again, and other fields, without moving it.
      let res = await patch("ui-carried", { ...legacy, enabled: false, expectedUpdatedAt: (await version()).updatedAt });
      expect(res.status).toBe(200);
      res = await patch("ui-carried", { ...legacy, enabled: true, confirmFiles: 0, expectedUpdatedAt: (await version()).updatedAt });
      expect(res.status).toBe(200);
      res = await patch("ui-carried", { ...legacy, patterns: ["sms-*.xml"], confirmFiles: 0, expectedUpdatedAt: (await version()).updatedAt });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ local: hidden, patterns: ["sms-*.xml"] });

      // A folder kept from config.toml goes back exactly as stored, odd spacing and all.
      const spaced = `${hidden} `;
      mkdirSync(spaced, { recursive: true });
      db.run("UPDATE inbox_sources SET config = json_set(config, '$.local', ?) WHERE name = 'ui-carried'", [spaced]);
      res = await patch("ui-carried", { ...legacy, local: spaced, patterns: ["sms-*.xml"], enabled: false, expectedUpdatedAt: (await version()).updatedAt });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ local: spaced, enabled: false });
      db.run("UPDATE inbox_sources SET config = json_set(config, '$.local', ?, '$.enabled', json('true')) WHERE name = 'ui-carried'", [hidden]);

      // Moving it, or making it a local source, means an inbox folder name.
      const current = { ...legacy, patterns: ["sms-*.xml"] };
      expect(await refusal(patch("ui-carried", { ...current, local: join(hidden, "..", "other"), expectedUpdatedAt: (await version()).updatedAt })))
        .toMatchObject({ status: 400, field: "local" });
      expect(await refusal(patch("ui-carried", { ...current, type: "local", remote: undefined, expectedUpdatedAt: (await version()).updatedAt })))
        .toMatchObject({ status: 400, field: "local" });
      res = await patch("ui-carried", { ...current, local: "ui-carried", confirmFiles: 0, expectedUpdatedAt: (await version()).updatedAt });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ local: "ui-carried", folder: join(base, "ui-carried") });
    } finally {
      rmSync(join(dirname(config.database.path), ".rclone"), { recursive: true, force: true });
    }
  });

  test("an unchanged legacy value is kept, and only a changed one is checked", async () => {
    const legacy = { type: "local", local: join(base, "ui-legacy"), parser: "whatsapp-backup", account: "personal", extra: "kept" };
    mkdirSync(legacy.local);
    getAppStateDb().run("INSERT INTO inbox_sources (name, config) VALUES ('ui-legacy', ?)", [JSON.stringify(legacy)]);
    const { sources } = await (await app.request("/api/inbox/sources")).json();
    const { updatedAt } = sources.find((source: { name: string }) => source.name === "ui-legacy");
    const res = await patch("ui-legacy", { ...legacy, enabled: false, expectedUpdatedAt: updatedAt });
    expect(res.status).toBe(200);
    const row = getAppStateDb().query<{ config: string }, []>("SELECT config FROM inbox_sources WHERE name = 'ui-legacy'").get();
    expect(JSON.parse(row?.config ?? "{}")).toEqual({ ...legacy, enabled: false });
  });
});

describe("account suggestions", () => {
  test("suggests the Spotify sync label even before any plays arrive", async () => {
    const db = getAppStateDb();
    const before = getSyncState(db, "spotify");
    try {
      setSyncState(db, "spotify", { account_name: "music-account", access_token: "synthetic" });
      const response = await app.request("/api/inbox/accounts?parser=spotify-history");
      const result = await response.json();
      expect(result.accounts[0]).toBe("music-account");
      expect(result).toEqual({ accounts: expect.arrayContaining(["music-account"]) });
    } finally {
      if (before === null) deleteSyncState(db, "spotify");
      else setSyncState(db, "spotify", before);
    }
  });

  test("lists the parser's existing accounts that pass its format", async () => {
    const db = getDb();
    const insert = db.prepare("INSERT INTO events (source, source_id, source_account, type, timestamp, raw_data) VALUES ('whatsapp', ?, ?, 'message:dm', '2026-01-01T00:00:00Z', '{}')");
    insert.run("ui-1", "+447700900123");
    insert.run("ui-2", "personal");
    try {
      const res = await app.request("/api/inbox/accounts?parser=whatsapp-backup");
      expect(await res.json()).toEqual({ accounts: ["+447700900123"] });
      expect(await (await app.request("/api/inbox/accounts?parser=jellyfin-activity")).json()).toEqual({ accounts: [] });
      expect((await app.request("/api/inbox/accounts?parser=nope")).status).toBe(400);
    } finally {
      db.run("DELETE FROM events WHERE source = 'whatsapp' AND source_id IN ('ui-1', 'ui-2')");
    }
  });
});

describe("refused requests", () => {
  test("over Funnel, every inbox source route is refused", async () => {
    const funnel = { ...JSON_HEADERS, "Tailscale-Funnel-Request": "?1" };
    for (const [path, method] of [
      ["/api/inbox/sources", "GET"], ["/api/inbox/accounts?parser=amex", "GET"],
      ["/api/inbox/sources", "POST"], ["/api/inbox/sources/ui-sms", "PATCH"],
    ] as const) {
      const res = await app.request(path, { method, headers: funnel, ...(method === "GET" ? {} : { body: JSON.stringify(sms) }) });
      expect({ path, method, status: res.status }).toEqual({ path, method, status: 403 });
    }
    expect(getAppStateDb().query("SELECT 1 FROM inbox_sources WHERE name = 'ui-sms'").get()).toBeNull();
  });

  test("a cross-site request can't add or change a source", async () => {
    const crossSite = { ...JSON_HEADERS, "Sec-Fetch-Site": "cross-site" };
    expect((await create(sms, crossSite)).status).toBe(403);
    expect((await patch("ui-sms", sms, crossSite)).status).toBe(403);
    expect(getAppStateDb().query("SELECT 1 FROM inbox_sources WHERE name = 'ui-sms'").get()).toBeNull();
  });
});
