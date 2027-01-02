import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Hono } from "hono";
import { deleteSecret, setSecret } from "../config/secrets";
import { deleteSyncState, getAppStateDb, getSyncState, setSyncState } from "../db/app-state";
import { wrapDatabase } from "../db/pool";
import { getDb, initDb } from "../db/schema";
import { insertInboxSource } from "../inbox/sources-store";
import { conversationFollows } from "../mcp/follows";
import { DISCORD_SUBSCRIPTIONS_KEY } from "../platforms/discord/shared/subscription";
import { buildMsgstore, type FixtureMessage } from "../platforms/whatsapp/msgstore-fixture";
import { importMacMessages, importMsgstore } from "../platforms/whatsapp/parser";
import { T3_FOLLOWS, WHATSAPP_SUBSCRIPTION } from "../shared/t3-integration";
import { upsertSyncSourcePatch } from "../sync/config";
import { fakeT3 } from "../testing/t3";
import { deliverSubscriptions } from "../workspaces/subscriptions";
import { T3_SECRET } from "../workspaces/t3-client";
import { authMiddleware } from "./auth";
import { subscriptionRoutes } from "./subscriptions";

const db = getDb();
initDb(db);
const state = getAppStateDb();
const api = new Hono().use("/api/*", authMiddleware).route("/", subscriptionRoutes(wrapDatabase(db), true));
const origin = "https://localhost";
const headers = { authorization: "Basic " + btoa(":synthetic"), origin, "Content-Type": "application/json" };
const project = { id: "project", title: "School" };
const chat = { id: "study", title: "Planning" };
const address = { environment: crypto.randomUUID(), project: project.id, thread: chat.id };
const signal = new AbortController().signal;
const follow = conversationFollows(wrapDatabase(db), origin, () => true);
const tick = () => deliverSubscriptions(signal);
const url = (id: string) => origin + WHATSAPP_SUBSCRIPTION + "?" + new URLSearchParams({ conversationId: id });
const start = (id: string) => api.request(url(id), { headers, method: "POST", body: JSON.stringify({ target: { project, chat } }) });
const status = async (id: string) => (await api.request(url(id), { headers })).json();
const list = async () => (await api.request(origin + T3_FOLLOWS, { headers })).json();
const sends: { message: string; clientRequestId: string }[] = [];
let reject = false;
const t3 = fakeT3(({ name, arguments: args }) => {
  if (name === "t3_project_read") return { ...project, workspaceRoot: "/example", deletedAt: null };
  if (name === "t3_thread_list") return { projectId: project.id, nextCursor: null,
    threads: [{ threadId: chat.id, link: `t3-thread://v2/${address.environment}/study`, title: chat.title }] };
  if (name !== "t3_thread_send") return new Error("unexpected");
  sends.push({ message: String(args.message), clientRequestId: String(args.clientRequestId) });
  return reject ? new Error("retry") : { threadId: chat.id, delivery: "queued" };
});

const options = { sourceAccount: "+447700900000", importBatch: "whatsapp-follow-test" };
const number = "+447700900001";
const phone = "447700900001@s.whatsapp.net";
const bob = "447700900002@s.whatsapp.net";
const lid = "100000000000001@lid";
const group = "120363000000000001@g.us";
const future = Date.UTC(2099, 0, 1);
const message = (chat: string, keyId: string, overrides: Partial<FixtureMessage> = {}): FixtureMessage =>
  ({ chat, keyId, text: keyId, timestamp: future, fromMe: false, ...overrides });
function backup(messages: FixtureMessage[], lidMap = {}, disappearingSeconds = 0, subject?: string) {
  using store = buildMsgstore({ messages, lidMap, chats: [{ jid: phone, disappearingSeconds }, { jid: bob }, { jid: lid }, { jid: group, subject }] });
  return importMsgstore(db, store, options);
}
function mac(chat: string, key: string, text: string | null = key, timestamp = future) {
  return importMacMessages(db, [{ _id: 1, fresh: 1, recent: 1, deleted: text === null ? 1 : 0, chat_jid: chat, key_id: key, text_data: text, timestamp,
    chat_subject: null, session_type: 0, from_me: 0, message_type: 0, status: null, sender_jid: null }], options);
}
const eventId = (text: string) => db.query<{ id: number }, [string, string]>(
  "SELECT id FROM events WHERE import_batch=? AND content=?").get(options.importBatch, text)!.id;
const identify = (id: string, name: string) => {
  const contact = db.run("INSERT INTO contacts (display_name) VALUES (?)", [name]).lastInsertRowid;
  db.run("UPDATE identities SET contact_id=? WHERE platform='phone' AND platform_id=?", [contact, id]);
  return contact;
};

const password = process.env.AUTH_PASSWORD;
beforeEach(() => {
  process.env.AUTH_PASSWORD = "synthetic";
  setSecret(T3_SECRET, JSON.stringify({ ...t3.connection, expiresAt: Date.UTC(2100, 0, 1) }));
  upsertSyncSourcePatch("whatsapp-mac", { enabled: true }, state);
  sends.length = 0;
  reject = false;
});
afterEach(() => {
  setSystemTime();
  deleteSecret(T3_SECRET);
  deleteSyncState(state, DISCORD_SUBSCRIPTIONS_KEY);
  state.run("DELETE FROM sync_sources WHERE source='whatsapp-mac'");
  state.run("DELETE FROM inbox_sources WHERE name='follow-test'");
  db.run("DELETE FROM events WHERE import_batch=?", [options.importBatch]);
  db.run("DELETE FROM whatsapp_lid_map WHERE source_account=?", [options.sourceAccount]);
  db.run("DELETE FROM whatsapp_backup_state WHERE source_account=?", [options.sourceAccount]);
  db.run("DELETE FROM identities WHERE (platform='phone' AND platform_id IN (?, ?, '+447700900002')) OR (platform='whatsapp' AND platform_id='lid:100000000000001')",
    [options.sourceAccount, number]);
  db.run("DELETE FROM contacts WHERE display_name IN ('Alice Example', 'Bob Example')");
  if (password === undefined) delete process.env.AUTH_PASSWORD;
  else process.env.AUTH_PASSWORD = password;
});
afterAll(() => {
  t3[Symbol.dispose]();
  db.close();
});

test("Mac completion, calls and history stay out, while missed and late texts and my own replies arrive once", async () => {
  const hour = 3_600_000;
  setSystemTime(new Date(future - 2 * hour));
  backup([message(phone, "history")]);
  expect((await api.request(url(number))).status).toBe(401);
  expect((await start(number)).status).toBe(200);
  setSystemTime(new Date(future));
  expect(mac(phone, "from Mac").stats.imported).toBe(1);
  const id = eventId("from Mac");
  await tick();
  expect(sends[0]?.message).toContain("Timeline update from WhatsApp");
  expect(sends[0]?.message).toContain("from Mac");
  setSystemTime(new Date(future + 8 * hour));
  backup([message(phone, "from Mac", { timestamp: future + 1 }), message(phone, "before", { timestamp: future - 27 * hour }), message(phone, "missed", { timestamp: future - 3 * hour }),
    message(phone, "call", { callSeconds: 42, text: null }), message(bob, "elsewhere"),
    message(phone, "late", { timestamp: future - hour }), message(phone, "mine", { fromMe: true })]);
  expect(eventId("from Mac")).toBe(id);
  await tick();
  await tick();
  expect(sends).toHaveLength(2);
  expect(sends[1]?.message).toContain('"sender":"You","is_self":true,"text":"mine"');
  expect(sends[1]?.message).toContain('"sender":"Unknown sender","is_self":false,"text":"late"');
  // Sent an hour before the follow, but Timeline didn't have it then.
  expect(sends[1]?.message).toContain('"text":"missed"');
  expect(JSON.stringify(sends)).not.toMatch(/history|before|elsewhere|447700|@|42s call/);
  expect(sends[1]?.message).not.toContain("from Mac");
  const call = eventId("0m 42s call");
  expect(await follow(address, { event_id: call }, signal)).toHaveProperty("error");
});

test("the inbox alone enables following and the backup timer pauses and resumes it", async () => {
  backup([message(phone, "never imported")], {}, 60);
  expect((await status(number)).unavailable).toContain("disappearing");
  backup([message(phone, "old")]);
  upsertSyncSourcePatch("whatsapp-mac", { enabled: false }, state);
  expect((await status(number)).unavailable).toContain("WhatsApp for Mac");
  insertInboxSource(state, "follow-test", { type: "local", parser: "whatsapp-backup", local: "test-backups" });
  expect((await start(number)).status).toBe(200);
  backup([message(phone, "disappearing")], {}, 60);
  expect((await start(number)).status).toBe(409);
  expect((await status(number)).unavailable).toContain("disappearing");
  await tick();
  expect((await list())[0].problem).toContain("disappearing");
  backup([]);
  await tick();
  expect((await list())[0].problem).toBeNull();
  state.run("UPDATE inbox_sources SET config=json_set(config, '$.enabled', json('false')) WHERE name='follow-test'");
  backup([message(phone, "after")]);
  await tick();
  expect((await list())[0].problem).toContain("WhatsApp for Mac");
  expect(sends).toHaveLength(0);
  upsertSyncSourcePatch("whatsapp-mac", { enabled: true }, state);
  await tick();
  expect(sends[0]?.message).toContain("after");
  expect(sends[0]?.message).not.toContain("disappearing");
});

test("an idle agent follow moves to the number chat and delivers only the next message", async () => {
  backup([message(lid, "old")]);
  const result = await follow(address, { event_id: eventId("old") }, signal);
  expect(result).toMatchObject({ text: expect.stringContaining("WhatsApp conversation") });
  expect(JSON.stringify(result)).not.toMatch(/447700|100000|@lid/);
  const { id } = (await status(lid)).rows[0];
  mac(lid, "sent");
  await tick();
  expect(sends[0]?.message).toContain("sent");
  backup([], { [lid]: phone });
  await tick();
  expect((await status(lid)).rows).toEqual([]);
  expect((await status(number)).rows).toMatchObject([{ id, agent: true, problem: null }]);
  expect((await start(number)).status).toBe(409);
  backup([message(phone, "new")]);
  await tick();
  await tick();
  expect(sends).toHaveLength(2);
  expect(sends[1]?.message).toContain('"text":"new"');
  expect(sends[1]?.message).not.toMatch(/"text":"(old|sent)"/);
  expect((await list())[0].eventId).toBe(eventId("new"));
  expect(JSON.stringify(await follow(address, "list", signal))).not.toMatch(/447700|100000|@lid/);
  expect((await api.request(url(number), { method: "DELETE", headers, body: JSON.stringify({ stop: id }) })).status).toBe(200);
  expect(await follow(address, "list", signal)).toEqual({ text: "[]" });
});

test.each(["conversation", "filter"])("%s follows skip edits and withdraw deleted texts from a retry", async kind => {
  backup([message(phone, "old")]);
  setSystemTime(new Date(Date.now() - 60000));
  if (kind === "conversation") await start(number);
  else await follow(address, { filter: { source: "whatsapp" } }, signal);
  setSystemTime();
  const timestamp = Date.now() - 1000;
  backup([message(phone, "sent", { timestamp })]);
  await tick();
  expect(sends).toHaveLength(1);
  expect(mac(phone, "sent", "edited", timestamp).stats.updated).toBe(1);
  setSystemTime(new Date(Date.now() + 3600000));
  await tick();
  expect(sends).toHaveLength(1);
  backup([message(phone, "withdrawn", { timestamp })]);
  reject = true;
  await tick();
  expect(sends[1]?.message).toContain("withdrawn");
  expect(mac(phone, "withdrawn", null, timestamp).stats.updated).toBe(1);
  reject = false;
  await tick();
  expect(sends).toHaveLength(2);
  expect(getSyncState<{ pending: number[] }[]>(state, DISCORD_SUBSCRIPTIONS_KEY)?.[0]?.pending).toEqual([]);
});

test("a pending retry keeps its delivery ID when the chat moves", async () => {
  backup([message(lid, "old")]);
  const { id } = (await (await start(lid)).json()).rows[0];
  backup([message(lid, "pending")]);
  reject = true;
  await tick();
  reject = false;
  backup([message(phone, "later")], { [lid]: phone });
  await tick();
  expect((await status(number)).rows[0].id).toBe(id);
  expect(sends[1]?.clientRequestId).toBe(sends[0]?.clientRequestId);
  expect(sends[1]?.message).toContain("pending");
  expect(sends[1]?.message).not.toContain("later");
  await tick();
  expect(sends[2]?.message).toContain("later");
  expect(sends[2]?.message).not.toContain("pending");
});

test("a missing conversation reports a problem", async () => {
  backup([message(lid, "old")]);
  await start(lid);
  db.run("DELETE FROM events WHERE import_batch=?", [options.importBatch]);
  await tick();
  expect((await list())[0]).toMatchObject({ title: "Unavailable", problem: expect.stringContaining("WhatsApp") });
});

test("a disputed LID follow reports a problem instead of choosing a number", async () => {
  backup([message(lid, "old")]);
  await start(lid);
  backup([], { [lid]: phone });
  backup([message(phone, "first"), message(bob, "second")], { [lid]: bob });
  await tick();
  expect(sends).toHaveLength(0);
  expect((await status(lid)).rows[0].problem).toContain("disagree");
  expect(JSON.stringify(await follow(address, "list", signal))).not.toMatch(/447700|100000|@lid/);
});

test("a number chat keeps delivering when a second LID claims the number", async () => {
  backup([message(phone, "old")], { [lid]: phone });
  await start(number);
  backup([message(phone, "by number")], { "100000000000002@lid": phone });
  await tick();
  expect(sends[0]?.message).toContain("by number");
  expect((await status(number)).unavailable).toBeUndefined();
  expect((await list())[0].problem).toBeNull();
});

test("the same T3 chat keeps only the number follow when it already follows both chats", async () => {
  backup([message(lid, "first"), message(phone, "second")]);
  expect((await start(lid)).status).toBe(200);
  const { id } = (await (await start(number)).json()).rows[0];
  backup([message(phone, "once")], { [lid]: phone });
  await tick();
  expect(await list()).toMatchObject([{ id }]);
  expect((await status(lid)).rows).toEqual([]);
  expect(sends).toHaveLength(1);
  expect(sends[0]?.message).toContain('"text":"once"');
  backup([message(phone, "next")]);
  await tick();
  expect(sends).toHaveLength(2);
  expect(sends[1]?.message).toContain('"text":"next"');
});

test("a WhatsApp filter alongside a chat follow sends the call once without its number", async () => {
  backup([message(phone, "old")]);
  setSystemTime(new Date(Date.now() - 60_000));
  expect((await start(number)).status).toBe(200);
  expect(await follow(address, { filter: { source: "whatsapp" } }, signal)).toHaveProperty("text");
  setSystemTime();
  const timestamp = Date.now() - 1000;
  backup([message(phone, "call", { callSeconds: 42, text: null, timestamp }), message(phone, "text only", { timestamp })]);
  await tick();
  await tick();
  expect(sends).toHaveLength(2);
  const filtered = sends.find(send => send.message.includes("your event filter"));
  expect(filtered?.message).toContain("0m 42s call");
  expect(filtered?.message).toContain("WhatsApp conversation");
  expect(filtered?.message).not.toContain("text only");
  const direct = sends.find(send => send.message.includes("update from WhatsApp"));
  expect(direct?.message).toContain("text only");
  expect(direct?.message).not.toContain("0m 42s call");
  expect(JSON.stringify(sends)).not.toMatch(/447700|@/);
});

test("hiding a direct contact blocks setup and stops an existing follow, including outgoing messages", async () => {
  backup([message(phone, "old")]);
  const alice = identify(number, "Alice Example");
  await start(number);
  expect((await list())[0].title).toBe("Alice Example");
  db.run("UPDATE contacts SET hidden=1 WHERE id=?", [alice]);
  backup([message(phone, "mine", { fromMe: true })]);
  expect((await start(number)).status).toBe(409);
  await tick();
  expect(sends).toHaveLength(0);
  expect((await list())[0]).toMatchObject({ title: "Unavailable", problem: expect.stringContaining("WhatsApp") });
  expect(JSON.stringify(await follow(address, "list", signal))).not.toMatch(/Alice|447700/);
});

test("group titles and sender names mask identifiers in tools and updates", async () => {
  const subject = "Trip with 07700 900123";
  backup([message(group, "old", { sender: phone })], {}, 0, subject);
  db.run("UPDATE identities SET display_name=? WHERE platform='phone' AND platform_id=?", [lid, number]);
  const result = await follow(address, { event_id: eventId("old") }, signal);
  expect(result).toMatchObject({ text: expect.stringContaining("WhatsApp conversation") });
  expect((await list())[0].title).toBe(subject);
  backup([message(group, "new", { sender: phone })], {}, 0, group);
  await tick();
  expect(sends[0]?.message).toContain('"sender":"Unknown sender"');
  expect(JSON.stringify([result, sends, await follow(address, "list", signal)])).not.toMatch(/07700|447700|100000|120363|@lid|@g.us/);
});

test("unnamed groups use visible contacts for both conversation and filter deliveries", async () => {
  backup([message(group, "old", { sender: phone }), message(group, "other", { sender: bob })]);
  const alice = identify(number, "Alice Example");
  identify("+447700900002", "Bob Example");
  await start(group);
  backup([message(group, "hidden", { sender: phone }), message(group, "visible", { sender: bob }), message(group, "unknown", { sender: lid })]);
  reject = true;
  await tick();
  expect(sends[0]?.message).toContain("Alice Example");
  db.run("UPDATE contacts SET hidden=1 WHERE id=?", [alice]);
  reject = false;
  await tick();
  expect(sends[1]?.message).toContain('"conversation":"Bob Example and 1 other"');
  expect(sends[1]?.message).not.toMatch(/Alice|hidden|447700|@lid|100000|@g.us/);
  deleteSyncState(state, DISCORD_SUBSCRIPTIONS_KEY);
  await follow(address, { filter: { source: "whatsapp" } }, signal);
  const rows = getSyncState<object[]>(state, DISCORD_SUBSCRIPTIONS_KEY)!;
  setSyncState(state, DISCORD_SUBSCRIPTIONS_KEY, rows.map(row => ({ ...row, since: new Date(Date.now() - 60000).toISOString() })));
  backup([message(group, "filter message", { sender: bob, timestamp: Date.now() })]);
  await tick();
  expect(sends[2]?.message).toContain('"conversation":"Bob Example and 1 other"');
  expect(sends[2]?.message).not.toMatch(/Alice|447700|100000|@/);
});
