import { afterAll, afterEach, beforeAll, beforeEach, expect, type Mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type InboxSourceConfig, loadConfig } from "../config";
import { getAppStateDb } from "../db/app-state";
import { inboxSourcesImported } from "../inbox/sources-store";
import { app } from "./index";
import { getStartupConfig, setServiceComponents } from "./status";

const login = "phone@example.com";
const dir = mkdtempSync(join(tmpdir(), "upload-token-"));
const configPath = join(dir, "config.toml");
const previousConfig = getStartupConfig();
const config = await loadConfig();
let secret: string;
const previousPassword = process.env.AUTH_PASSWORD;

function cli(...args: string[]) {
  return Bun.spawnSync([process.execPath, "src/service.ts", "upload-token", ...args], {
    env: { ...process.env, TIMELINE_CONFIG: configPath },
  });
}

const calls: InboxSourceConfig = {
  type: "local", local: join(dir, "calls"), account: "test-phone", parser: "sms-backup-restore", patterns: ["*.xml"],
};
const whatsapp: InboxSourceConfig = {
  type: "local", local: join(dir, "whatsapp"), account: "+447700900000", parser: "whatsapp-backup", patterns: ["*.crypt15"],
};

/** Sources live in app-state.db once the API has copied config.toml's (none, in tests). */
function storeSource(name: string, source: InboxSourceConfig | null) {
  const db = getAppStateDb();
  db.run("DELETE FROM inbox_sources WHERE name = ?", [name]);
  if (source) db.run("INSERT INTO inbox_sources (name, config) VALUES (?, ?)", [name, JSON.stringify(source)]);
}

beforeAll(async () => {
  mkdirSync(join(dir, "calls"));
  mkdirSync(join(dir, "whatsapp"));
  writeFileSync(configPath, `[inbox]
archive_path=${JSON.stringify(join(dir, "archive"))}
`);
  expect(inboxSourcesImported(getAppStateDb())).toBe(true);
  storeSource("calls", calls);
  storeSource("whatsapp", whatsapp);
  const sourceConfig = await loadConfigFromFixture();
  config.inbox = sourceConfig.inbox;
  setServiceComponents({ config, watcherEnabled: true });
  const issued = cli("create", "--label", "test-phone", "--source", "calls", "--source", "whatsapp", "--tailnet-login", login);
  expect(issued.exitCode).toBe(0);
  secret = issued.stdout.toString().trim();
  expect(/^tlu_[A-Za-z0-9_-]{43}$/.test(secret)).toBe(true);
  process.env.AUTH_PASSWORD = crypto.randomUUID();
});

// Streamed uploads need more free space than an in-memory temporary directory may have.
const gib = 1024 ** 3;
type Statfs = Awaited<ReturnType<typeof fsPromises.statfs>>;
let freeSpace: Mock<typeof fsPromises.statfs>;
beforeEach(() => { freeSpace = spyOn(fsPromises, "statfs").mockResolvedValue({ bavail: 1024 * gib, bsize: 1 } as Statfs); });
afterEach(() => { freeSpace.mockRestore(); });

async function loadConfigFromFixture() {
  const previous = process.env.TIMELINE_CONFIG;
  process.env.TIMELINE_CONFIG = configPath;
  try { return await loadConfig(); }
  finally { process.env.TIMELINE_CONFIG = previous; }
}

afterAll(() => {
  storeSource("calls", null);
  storeSource("whatsapp", null);
  if (previousPassword === undefined) delete process.env.AUTH_PASSWORD;
  else process.env.AUTH_PASSWORD = previousPassword;
  setServiceComponents({ config: previousConfig, watcherEnabled: false });
});

function request(path: string, init: RequestInit = {}, peerAddress = "127.0.0.1") {
  return app.request(path, { ...init, headers: {
    Authorization: `Bearer ${secret}`, "Tailscale-User-Login": login, ...init.headers,
  } }, { peerAddress });
}

function upload(source: string, filename = "calls.xml", contents = "<calls/>", headers?: Record<string, string>) {
  const body = new FormData();
  body.append("source", source);
  body.append("file", new File([contents], filename));
  return request("/api/inbox/upload", { method: "POST", body, headers });
}

test("Pixel-scoped uploads preserve the Recorder name and import once", async () => {
  const { sample } = await import("../platforms/pixel-recorder/seed");
  const { processSource } = await import("../inbox/process");
  const source = "pixel-recorder";
  const local = join(dir, source);
  mkdirSync(local);
  const pixel: InboxSourceConfig = { type: "local", local, parser: source, patterns: ["*.m4a"] };
  storeSource(source, pixel);
  try {
    const { bytes } = sample(new Date(2026, 2, 10, 9, 42, 55));
    const file = "Copy of Tuesday at 09_42.m4a";
    const path = source + "/" + encodeURIComponent(file);
    expect((await put(path, bytes)).status).toBe(403);
    const issued = cli("create", "--label", "pixel", "--source", source, "--tailnet-login", login);
    expect(issued.exitCode).toBe(0);
    const headers = { Authorization: "Bearer " + issued.stdout.toString().trim() };
    expect((await put(source + "/other.wav", bytes, headers)).status).toBe(400);
    expect((await put(path, bytes, headers)).status).toBe(200);
    expect((await put(path, bytes, headers)).status).toBe(200);
    expect(readdirSync(local)).toEqual([file]);
    const inbox = { inbox_path: dir, archive_path: join(dir, "archive"), sources: { [source]: pixel } };
    expect(await processSource(inbox, source, pixel, {})).toMatchObject({ eventsAdded: 1, errors: [] });
    expect((await put(path, bytes, headers)).status).toBe(200);
    const original = source + "/" + encodeURIComponent("Tuesday at 09_42.m4a");
    expect((await put(original, bytes, headers)).status).toBe(200);
    expect(await processSource(inbox, source, pixel, {})).toMatchObject({ eventsAdded: 0, errors: [] });
  } finally {
    storeSource(source, null);
  }
});

test("only the named source accepts the file", async () => {
  const response = await upload("calls");
  expect(response.status).toBe(200);
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(await Bun.file(join(dir, "calls", "calls.xml")).text()).toBe("<calls/>");
  expect((await upload("other")).status).toBe(403);
});

test("a token upload is not refused for its Origin; the same request without a token is", async () => {
  const crossSite = { Origin: "https://uploader.example", "Sec-Fetch-Site": "cross-site" };
  const body = () => { const form = new FormData(); form.append("source", "calls"); form.append("file", new File(["<calls/>"], "cross-origin.xml")); return form; };
  expect((await request("/api/inbox/upload", { method: "POST", headers: crossSite, body: body() })).status).toBe(200);
  const refused = await app.request("/api/inbox/upload", { method: "POST", headers: crossSite, body: body() }, { peerAddress: "127.0.0.1" });
  expect(refused.status).toBe(403);
});


test("identical retries succeed in the inbox and archive without rewriting", async () => {
  const name = "retry.xml";
  const inbox = join(dir, "calls", name);
  const archive = join(dir, "archive", "calls", name);
  expect((await upload("calls", name)).status).toBe(200);
  for (const path of [inbox, archive]) {
    if (path === archive) {
      mkdirSync(join(dir, "archive", "calls"), { recursive: true });
      renameSync(inbox, archive);
    }
    const before = statSync(path, { bigint: true });
    const retry = await upload("calls", name);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ success: true, filename: name, jobId: expect.any(Number) });
    const conflict = await upload("calls", name, "<other/>");
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "filename_in_use" });
    expect(await Bun.file(path).text()).toBe("<calls/>");
    expect(statSync(path, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
    expect(existsSync(inbox)).toBe(path === inbox);
  }
});

test("simultaneous same-name token uploads preserve the winner", async () => {
  const directory = join(dir, "calls");
  for (const [name, second] of [["equal.xml", "<calls/>"], ["different.xml", "<other/>"]] as const) {
    const before = readdirSync(directory);
    const contents = ["<calls/>", second];
    const responses = await Promise.all(contents.map(bytes => upload("calls", name, bytes)));
    const statuses = responses.map(response => response.status);
    expect([...statuses].sort()).toEqual(second === contents[0] ? [200, 200] : [200, 409]);
    expect(await Bun.file(join(directory, name)).text()).toBe(contents[statuses.indexOf(200)]);
    expect(readdirSync(directory).sort()).toEqual([...before, name].sort());
  }
});

test("uploads require an archive and a fixed-account parser", async () => {
  const archive = config.inbox.archive_path;
  delete config.inbox.archive_path;
  try {
    const res = await upload("calls");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "source_not_token_eligible" });
  } finally { config.inbox.archive_path = archive; }
  storeSource("calls", { ...calls, account: "" });
  try { expect((await upload("calls")).status).toBe(403); }
  finally { storeSource("calls", calls); }
  storeSource("calls", { ...calls, parser: "google-takeout" });
  try {
    const res = await upload("calls");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "source_not_token_eligible" });
  } finally { storeSource("calls", calls); }
});

test("a shared source directory refuses token uploads", async () => {
  storeSource("shared", calls);
  try { expect((await upload("calls")).status).toBe(403); }
  finally { storeSource("shared", null); }
});

test("other paths refuse a token", async () => {
  for (const path of ["/api/events", "/api/events/1", "/api/media/file", "/api/day", "/status.md", "/mcp", "/api/sync/sources"]) {
    expect((await request(path)).status).toBe(403);
  }
});

const whoami = "/api/upload/whoami";
test("token list reports only the last successful request's companion build", async () => {
  const build = () => JSON.parse(cli("list").stdout.toString()).find((row: { label: string }) => row.label === "test-phone").companion_build;
  const headers = { "X-Timeline-Companion-Build": "2048" };
  expect((await request(whoami, { headers })).status).toBe(200);
  expect(build()).toBe(2048);
  expect((await request(whoami, {}, "192.0.2.1")).status).toBe(403);
  expect(build()).toBe(2048);
  expect((await request(whoami, { headers: { "X-Timeline-Companion-Build": "unknown" } })).status).toBe(200);
  expect(build()).toBeNull();
  expect((await put("calls/build.xml", "<calls/>", headers)).status).toBe(200);
  expect(build()).toBe(2048);
  expect((await request(whoami)).status).toBe(200);
  expect(build()).toBeNull();
  expect((await upload("calls", "build-form.xml", "<calls/>", headers)).status).toBe(200);
  expect(build()).toBe(2048);
});

test("identity requires a loopback peer and matching login", async () => {
  const missing = await app.request(whoami, { headers: { Authorization: `Bearer ${secret}` } }, { peerAddress: "127.0.0.1" });
  expect(missing.status).toBe(403);
  expect(await missing.json()).toEqual({ error: "tailnet_only" });
  for (const [path, method] of [[whoami, "GET"], ["/api/inbox/upload", "POST"]]) {
    const funnel = await request(path, { method, headers: { "Tailscale-Funnel-Request": "?1" } });
    expect(funnel.status).toBe(403);
    expect(await funnel.text()).toBe("Forbidden");
  }
  expect((await request(whoami, {}, "192.0.2.1")).status).toBe(403);
  expect((await request(whoami, { headers: { "Tailscale-User-Login": "other@example.com" } })).status).toBe(403);
  expect(await (await request(whoami)).json()).toEqual({ label: "test-phone", sources: ["calls", "whatsapp"], tailnet_login: login });
});

test("the upload body limit precedes multipart parsing", async () => {
  const res = await request("/api/inbox/upload", { method: "POST", body: new Uint8Array(5 * 1024 * 1024 + 1) });
  expect(res.status).toBe(413);
});

// An HTTP client sends Content-Length for a body of known size; an in-process Request does not.
function put(path: string, body: BodyInit, headers: Record<string, string> = {}) {
  const length = typeof body === "string" ? new TextEncoder().encode(body).length : body instanceof Uint8Array ? body.length : undefined;
  return request("/api/inbox/upload/" + path, { method: "PUT", body, headers: length === undefined ? headers : { "Content-Length": String(length), ...headers } });
}

test("a streamed upload over the multipart limit publishes like a form upload", async () => {
  const contents = new Uint8Array(6 * 1024 * 1024).map((_, i) => i % 251);
  const res = await put("calls/large.xml", contents);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ success: true, filename: "large.xml", jobId: expect.any(Number) });
  expect(new Uint8Array(await Bun.file(join(dir, "calls", "large.xml")).arrayBuffer())).toEqual(contents);
  expect((await put("calls/large.xml", contents)).status).toBe(200);
  const changed = contents.slice();
  changed[changed.length - 1] ^= 1;
  expect((await put("calls/large.xml", changed)).status).toBe(409);
  expect(readdirSync(join(dir, "calls")).filter(name => name.startsWith("."))).toEqual([]);
});

test("a streamed upload is checked before its body is read", async () => {
  const tooLarge = await put("calls/huge.xml", "x", { "Content-Length": String(100 * 1024 * 1024 + 1) });
  expect(tooLarge.status).toBe(413);
  const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(3)); c.close(); } });
  expect((await put("calls/chunked.xml", stream)).status).toBe(411);
  expect(await (await put("other/x.xml", "<calls/>")).json()).toEqual({ error: "source_out_of_scope" });
  for (const name of ["a%2Fb.xml", ".hidden.xml", "calls.txt"]) expect((await put("calls/" + name, "<calls/>")).status).toBe(400);
  const cookieless = await app.request("/api/inbox/upload/calls/x.xml", { method: "PUT", body: "<calls/>" }, { peerAddress: "127.0.0.1" });
  expect(cookieless.status).toBe(401);
  const login = await app.request("/api/auth/status", { headers: { Authorization: "Basic " + btoa(":" + process.env.AUTH_PASSWORD) } });
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  const browser = await app.request("/api/inbox/upload/calls/x.xml", { method: "PUT", body: "<calls/>", headers: { Cookie: cookie, "Content-Length": "8" } });
  expect(await browser.json()).toEqual({ error: "token_required" });
  expect(readdirSync(join(dir, "calls"))).not.toContain("huge.xml");
});

test("the phone can confirm an exact WhatsApp import only after processing and with WhatsApp scope", async () => {
  const { buildMsgstore, encryptCrypt15 } = await import("../platforms/whatsapp/msgstore-fixture");
  const { processSource } = await import("../inbox/process");
  const key = crypto.getRandomValues(new Uint8Array(32));
  const store = buildMsgstore({ chats: [], messages: [] });
  const backup = encryptCrypt15(store.serialize(), key);
  store.close();
  const digest = new Bun.CryptoHasher("sha256").update(backup).digest("hex");
  const check = (hash: string, token = secret) => request(whoami, {
    headers: { Authorization: "Bearer " + token, "X-Timeline-WhatsApp-SHA256": hash },
  });
  const previous = process.env.WHATSAPP_BACKUP_KEY;
  try {
    process.env.WHATSAPP_BACKUP_KEY = Buffer.from(key).toString("hex");
    expect((await put("whatsapp/msgstore-test.db.crypt15", backup.slice())).status).toBe(200);
    expect(await (await check(digest)).json()).not.toHaveProperty("whatsappImportedAt");
    const inbox = { inbox_path: dir, archive_path: join(dir, "archive"), sources: { whatsapp } };
    expect(await processSource(inbox, "whatsapp", whatsapp, {})).toMatchObject({ errors: [] });
    const confirmed = await check(digest);
    expect(confirmed.headers.get("cache-control")).toBe("private, no-store");
    expect(await confirmed.json()).toMatchObject({ whatsappImportedAt: expect.stringMatching(/T\d\d:\d\d:\d\dZ$/) });
    expect(await (await check("0".repeat(64))).json()).not.toHaveProperty("whatsappImportedAt");
    const callsOnly = cli("create", "--label", "calls-only", "--source", "calls", "--tailnet-login", login);
    expect(callsOnly.exitCode).toBe(0);
    const other = await check(digest, callsOnly.stdout.toString().trim());
    expect(other.status).toBe(200);
    expect(await other.json()).not.toHaveProperty("whatsappImportedAt");
    storeSource("whatsapp", { ...whatsapp, enabled: false });
    expect(await (await check(digest)).json()).not.toHaveProperty("whatsappImportedAt");
  } finally {
    storeSource("whatsapp", whatsapp);
    if (previous === undefined) delete process.env.WHATSAPP_BACKUP_KEY;
    else process.env.WHATSAPP_BACKUP_KEY = previous;
  }
});

test("a WhatsApp backup may be streamed up to its parser's larger limit", async () => {
  const mib = 1024 * 1024;
  // Only the declared length matters before the body is read; these bodies are short, so an accepted one fails as cut off.
  expect((await put("calls/big.xml", "x", { "Content-Length": String(150 * mib) })).status).toBe(413);
  expect((await put("whatsapp/msgstore-big.db.crypt15", "x", { "Content-Length": String(150 * mib) })).status).toBe(500);
  expect((await put("whatsapp/msgstore-huge.db.crypt15", "x", { "Content-Length": String(1024 * mib + 1) })).status).toBe(413);
  expect((await put("whatsapp/msgstore.db", "x")).status).toBe(400);
  expect(readdirSync(join(dir, "whatsapp"))).toEqual([]);

  const backup = new Uint8Array(6 * mib).map((_, i) => i % 241);
  expect(await (await put("whatsapp/msgstore-20261201T020000Z.db.crypt15", backup)).json()).toMatchObject({ success: true });
  expect(new Uint8Array(await Bun.file(join(dir, "whatsapp", "msgstore-20261201T020000Z.db.crypt15")).arrayBuffer())).toEqual(backup);
});

test("a streamed upload is refused when it would leave under 10 GiB free", async () => {
  freeSpace.mockResolvedValue({ bavail: 10 * gib + 100, bsize: 1 } as Statfs);
  const refused = await put("calls/full.xml", "x".repeat(101));
  expect(refused.status).toBe(507);
  expect(await refused.json()).toEqual({ error: "insufficient_storage" });
  expect((await put("calls/fits.xml", "<calls/>")).status).toBe(200);
  expect(readdirSync(join(dir, "calls"))).not.toContain("full.xml");
});

test("a WhatsApp source takes only .crypt15 uploads, whatever its patterns", async () => {
  storeSource("whatsapp", { ...whatsapp, patterns: ["*"] });
  try {
    expect((await put("whatsapp/msgstore.db", "x")).status).toBe(400);
    expect((await upload("whatsapp", "msgstore.db", "x")).status).toBe(400);
    expect(readdirSync(join(dir, "whatsapp"))).not.toContain("msgstore.db");
  } finally { storeSource("whatsapp", whatsapp); }
});

test("only signed-in Google Timeline uploads can use the browser stream", async () => {
  const local = join(dir, "location");
  storeSource("location", { ...calls, local, parser: "google-timeline", patterns: ["*"] });
  const url = "/api/inbox/upload";
  const headers = {
    Authorization: "Basic " + btoa(":" + process.env.AUTH_PASSWORD),
    "X-Timeline-Source": "location", "X-Timeline-Filename": "My%20Timeline.json", "Content-Length": "2",
  };
  const send = (extra: Record<string, string> = {}) =>
    app.request(url, { method: "PUT", headers: { ...headers, ...extra }, body: "{}" });
  try {
    expect((await send({ Authorization: "" })).status).toBe(401);
    expect((await send({ Origin: "https://foreign.example.com" })).status).toBe(403);
    expect((await request(url, { method: "PUT", body: "{}" })).status).toBe(403);
    expect((await send({ "X-Timeline-Source": "calls", "X-Timeline-Filename": "calls.xml" })).status).toBe(400);
    expect((await send({ "X-Timeline-Filename": "wrong.zip" })).status).toBe(400);
    expect((await send({ "X-Timeline-Filename": "..%2Fother.json" })).status).toBe(400);
    expect((await send({ "Content-Length": String(512 * 1024 ** 2 + 1) })).status).toBe(413);
    expect((await send({ "X-Timeline-Updated-At": "stale" })).status).toBe(409);
    freeSpace.mockResolvedValue({ bavail: 10 * gib, bsize: 1 } as Statfs);
    expect((await send({ "Content-Length": String(512 * 1024 ** 2) })).status).toBe(507);
    expect(readdirSync(local)).toEqual([]);
    freeSpace.mockResolvedValue({ bavail: 11 * gib, bsize: 1 } as Statfs);
    expect((await send()).status).toBe(200);
    expect(await Bun.file(join(local, "My Timeline.json")).text()).toBe("{}");
  } finally {
    storeSource("location", null);
  }
});

test("ordinary requests and Funnel keep a 128 MiB body limit", async () => {
  const declared = { "Content-Length": String(128 * 1024 * 1024 + 1) };
  const cookie = (await app.request("/api/auth/status", { headers: { Authorization: "Basic " + btoa(":" + process.env.AUTH_PASSWORD) } }))
    .headers.get("set-cookie")?.split(";")[0] ?? "";
  const form = await app.request("/api/inbox/upload", { method: "POST", body: "x", headers: { Cookie: cookie, ...declared } });
  expect(form.status).toBe(413);
  expect(await form.json()).toEqual({ error: "request_too_large" });
  const json = await app.request("/api/contacts", { method: "POST", body: "{}", headers: { Cookie: cookie, "Content-Type": "application/json", ...declared } });
  expect(json.status).toBe(413);
  const funnel = await app.request("/mcp", { method: "POST", body: "{}", headers: { "Tailscale-Funnel-Request": "?1", ...declared } }, { peerAddress: "127.0.0.1" });
  expect(funnel.status).toBe(413);
});

test("an interrupted streamed upload leaves nothing behind", async () => {
  const jobs = () => getAppStateDb().query("SELECT COUNT(*) AS n FROM jobs").get() as { n: number };
  const before = jobs().n;
  const short = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(10)); c.close(); } });
  const failing = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(10)); c.error(new Error("connection reset")); } });
  for (const [name, body] of [["short.xml", short], ["reset.xml", failing]] as const) {
    expect((await put("calls/" + name, body, { "Content-Length": "20" })).status).toBe(500);
    expect(readdirSync(join(dir, "calls")).filter(file => file === name || file.startsWith("."))).toEqual([]);
  }
  expect(jobs().n).toBe(before);
});

test("a streamed upload survives partial disk writes", async () => {
  const probe = await open(join(dir, "probe"), "w");
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const write = prototype.write;
  // Each write takes at most 7 bytes of what it is given.
  const partial = spyOn(prototype, "write").mockImplementation(function (this: unknown, buffer: Uint8Array, offset = 0) {
    return write.call(this, buffer, offset, Math.min(7, buffer.length - offset));
  });
  try {
    const contents = new TextEncoder().encode("<calls>" + "x".repeat(100) + "</calls>");
    expect((await put("calls/partial.xml", contents)).status).toBe(200);
    expect(partial.mock.calls.length).toBeGreaterThan(10);
    expect(new Uint8Array(await Bun.file(join(dir, "calls", "partial.xml")).arrayBuffer())).toEqual(contents);
  } finally { partial.mockRestore(); }
});

test("the request log names the streamed route, not the file", async () => {
  const log = spyOn(console, "log");
  try {
    await put("calls/phone_20260101-120000__447700900999.xml", "<calls/>");
    const lines = log.mock.calls.map(call => String(call[0])).filter(line => line.includes("request.complete"));
    expect(lines.some(line => line.includes('"path":"/api/inbox/upload/:source/:filename"'))).toBe(true);
    expect(lines.some(line => line.includes("447700900999"))).toBe(false);
  } finally { log.mockRestore(); }
});

test("password login issues a usable cookie", async () => {
  const res = await app.request("/api/auth/status", { headers: { Authorization: "Basic " + btoa(":" + process.env.AUTH_PASSWORD) } });
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Login did not issue a cookie");
  expect((await (await app.request("/api/auth/status", { headers: { Cookie: cookie } })).json()).authenticated).toBe(true);
});

test("a fresh token gets 120 requests, then Retry-After", async () => {
  const issued = cli("create", "--label", "rate-test", "--source", "calls", "--tailnet-login", login);
  expect(issued.exitCode).toBe(0);
  const headers = { Authorization: "Bearer " + issued.stdout.toString().trim() };
  for (let i = 0; i < 120; i++) expect((await request(whoami, { headers })).status).toBe(200);
  const limited = await request(whoami, { headers });
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
});

test("list records usage without secrets and revocation is immediate", async () => {
  expect(cli("list").stdout.toString().includes(secret)).toBe(false);
  expect(JSON.parse(cli("list").stdout.toString()).find((row: { label: string }) => row.label === "test-phone").last_used_at).toBeTruthy();
  const create = () => cli("create", "--label", "test-phone", "--source", "calls", "--tailnet-login", login);
  expect(create().stderr.toString()).toContain("An active upload token already has label: test-phone");
  expect(cli("revoke", "test-phone").exitCode).toBe(0);
  expect(create().exitCode).toBe(0);
  expect((await request(whoami)).status).toBe(401);
  expect((await request(whoami, { headers: { Authorization: "Bearer tlu_" + crypto.randomUUID() } })).status).toBe(401);
});
