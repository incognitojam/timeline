import { afterEach, expect, test } from "bun:test";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initAppStateDb } from "../db/app-state";
import { deleteMemoryNote, saveMemoryNote, setProjectUsesAccountMemory } from "../db/memory-notes";
import { initDb } from "../db/schema";
import { Database } from "../db/sqlite";
import { importProjects, reconcileProjectLinks } from "../platforms/claude/projects";
import { gracefullyStopWorker } from "../scheduler/worker-control";
import { seed } from "../testing/seed";
import { workspaceRefresh } from "./refresh";

const uuid = "00000000-0000-4000-8000-000000000001";
const date = "2026-01-01T12:00:00Z";
const project = {
  uuid, name: "Garden", prompt_template: "Use metric units", is_private: true, is_starter_project: false,
  created_at: date, updated_at: date, creator: { uuid: "alice" },
  docs: [{ uuid: "one", filename: "../../AGENTS.md", content: "Seasonal calendar", created_at: date }],
};

const read = (path: string) => readFileSync(path, "utf8");
const mode = (path: string) => statSync(path).mode & 0o777;

function fixture(fileBacked = false) {
  const dir = mkdtempSync(join(tmpdir(), "workspaces-"));
  const root = join(dir, "workspaces");
  const db = new Database(join(dir, "timeline.db"));
  initDb(db);
  const app = new Database(fileBacked ? join(dir, "app-state.db") : ":memory:");
  if (fileBacked) app.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
  initAppStateDb(app);
  const refresh = workspaceRefresh(db, app, root);
  const insert = db.prepare(`INSERT INTO events
    (source, source_account, source_id, type, conversation_id, title, timestamp, content, tags, raw_data, people)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let serial = 0;
  function message(source: string, chat: string, content: string, opts: {
    account?: string; tags?: string[]; raw?: object; role?: string; people?: string[];
  } = {}) {
    insert.run(source, opts.account ?? "alice", String(++serial), source + ":message:" + (opts.role ?? "user"), chat,
      "Garden", date, content, JSON.stringify(opts.tags ?? []), JSON.stringify(opts.raw ?? {}), JSON.stringify(opts.people ?? []));
  }
  const search = (folder: string, word: string) => {
    const base = join(root, folder);
    return Array.from(new Bun.Glob(".timeline/**/*.md").scanSync({ cwd: base, dot: true }))
      .filter((file) => read(join(base, file)).includes(word)).join("\n");
  };
  cleanup = () => {
    db.close();
    app.close();
    for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
      const path = join(dir, name);
      if (lstatSync(path).isDirectory()) chmodSync(path, 0o700);
    }
  };
  return { db, app, root, refresh, message, search };
}

let cleanup: () => void;
afterEach(() => cleanup());

test("project links, not titles, select conversations and keep accounts and T3 tool items apart", async () => {
  const { db, app, root, message, refresh, search } = fixture();
  const tags = ["project:" + uuid, "project-link:inferred-memory-path"];
  await importProjects(db, [project], "alice", false);
  saveMemoryNote(app, { project: "garden", name: "beds", title: "Beds", kind: "project", summary: "West garden" });
  seed(db, () => {
    message("claude", "chat", "Plant carrots", { tags, raw: { conversation_summary: "Spring plans", content: [{ input: "omit me" }] } });
    message("claude", "chat", "Use compost", { tags, role: "assistant" });
    message("claude", "chat", "omit me", { tags, account: "bob" });
    message("claude", "other", "omit me", { tags: ["project:other"] });
    message("claude", "other", "omit me", { tags });
    message("chatgpt", "chat", "Personal news");
    message("claude", "plain", "Personal history");
    message("claude", "unresolved", "omit me", { raw: { content: [{ structured_content: { path_segments: ["notes", uuid] } }] } });
    message("claude-code", "coding", "omit me");
    const raw = { workspace_root: join(root, "garden"), message_id: "t3" };
    message("t3code", "thread", "T3 question", { raw });
    message("t3code", "thread", "omit me", { raw: { ...raw, sender_thread_id: "unrelated" } });
    message("t3code", "thread", "omit me", { raw: { workspace_root: raw.workspace_root, item_type: "proposed_plan" } });
    message("t3code", "gone", "omit me", { raw: { ...raw, thread_deleted: true } });
    message("t3code", "coding", "omit me", { raw: { ...raw, workspace_root: raw.workspace_root + "-code" } });
    message("t3code", "fresh", "Personal thread", { raw: { ...raw, workspace_root: join(root, "personal") } });
    message("claude", "plain", "password=omit me");
    db.run("INSERT INTO events(source,source_id,source_account,type,content,raw_data) VALUES('claude','memory:0','alice','claude:memory','omit me','{}')");
  });
  expect(refresh()).toBe(true);
  expect(readdirSync(root).sort()).toEqual(["garden", "personal"]);
  const garden = join(root, "garden");
  const cache = join(garden, ".timeline");
  expect(read(join(cache, "PROJECT.md"))).toContain("Use metric units");
  expect(read(join(cache, "memory/INDEX.md"))).toContain("West garden");
  expect(read(join(cache, "chats/INDEX.md"))).toContain("Spring plans");
  expect(read(join(garden, "AGENTS.md"))).toContain("save_memory_note");
  expect(existsSync(join(garden, "CLAUDE.md"))).toBe(false);
  expect(JSON.parse(read(join(garden, ".claude/settings.json")))).toEqual({ autoMemoryEnabled: false });
  expect(mode(root)).toBe(0o700);
  expect(mode(cache)).toBe(0o500);
  expect(mode(join(cache, "chats/INDEX.md"))).toBe(0o400);
  if (Bun.which("rg")) {
    const result = Bun.spawnSync(["rg", "Seasonal calendar"], { cwd: garden, stdin: "ignore" });
    expect(result.stdout.toString()).toContain(".timeline/docs/");
  }
  expect(search("garden", "Seasonal calendar")).toContain(".timeline/docs/");
  for (const term of ["Plant carrots", "Use compost", "T3 question"]) expect(search("garden", term)).toContain(".timeline/chats/");
  for (const term of ["Personal news", "Personal history", "Personal thread"]) expect(search("personal", term)).toContain(".timeline/chats/");
  expect(search("garden", "Personal news")).toBe("");
  expect(search("personal", "Plant carrots")).toBe("");
  for (const folder of ["garden", "personal"]) expect(search(folder, "omit me")).toBe("");
  expect(refresh()).toBe(false);
  await importProjects(db, [{ ...project, name: "New garden", docs: [], prompt_template: "" }], "alice", false);
  refresh();
  expect(search("garden", "Seasonal calendar")).toBe("");
  expect(search("garden", "Use metric units")).toBe("");
  expect(search("garden", "Plant carrots")).toBeTruthy();
  expect(search("garden", "West garden")).toBeTruthy();
  expect(readdirSync(root).sort()).toEqual(["garden", "personal"]);
});

test("scope and visibility changes remove stale files while preserving user files", () => {
  const { db, app, root, message, refresh, search } = fixture();
  const dir = join(root, "garden");
  const note = { name: "flowers", title: "Flowers", summary: "Iris", kind: "topic" };
  saveMemoryNote(app, { ...note, project: "" });
  saveMemoryNote(app, { ...note, project: "garden", summary: "Tulip", contactId: 1 });
  seed(db, () => {
    db.run("INSERT INTO contacts(id, display_name) VALUES(1, 'Alice')");
    db.run("INSERT INTO identities(platform, platform_id, contact_id) VALUES('claude', 'a', 1)");
    message("claude", "private", "Private question", { people: ["claude:a"] });
  });
  refresh();
  expect(search("garden", "Iris")).toBeTruthy();
  expect(search("garden", "Tulip")).toBeTruthy();
  expect(search("personal", "Private question")).toBeTruthy();
  const paths = ["AGENTS.md", ".claude/settings.json", ".ignore", "custom.md"];
  for (const path of paths) writeFileSync(join(dir, path), "custom");
  const cache = join(dir, ".timeline");
  chmodSync(cache, 0o700);
  writeFileSync(join(cache, "keep.md"), "mine");
  const unchanged = join(cache, "memory/project/flowers.md");
  const before = statSync(unchanged).ino;
  setProjectUsesAccountMemory(app, "garden", false);
  refresh();
  expect(statSync(unchanged).ino).toBe(before);
  expect(search("garden", "Iris")).toBe("");
  expect(search("personal", "Iris")).toBeTruthy();
  db.run("UPDATE contacts SET hidden = 1 WHERE id = 1");
  refresh();
  expect(search("garden", "Tulip")).toBe("");
  expect(search("personal", "Private question")).toBe("");
  setProjectUsesAccountMemory(app, "garden", true);
  deleteMemoryNote(app, "garden", "flowers");
  refresh();
  expect(existsSync(join(cache, "memory/INDEX.md"))).toBe(false);
  expect(read(join(cache, "keep.md"))).toBe("mine");
  for (const path of paths) expect(read(join(dir, path))).toBe("custom");
});

test("duplicate Claude slugs isolate documents by account, keeping ambiguous notes separate", async () => {
  const { db, app, root, message, refresh, search } = fixture();
  for (const account of ["alice", "bob"]) {
    await importProjects(db, [{ ...project, name: "../Garden!", docs: [{ ...project.docs[0], content: account + " document" }] }], account, false);
    message("claude", "same", account + " transcript", { account, tags: ["project:" + uuid] });
  }
  saveMemoryNote(app, { project: "garden", name: "beds", title: "Beds", kind: "project", summary: "Ambiguous" });
  refresh();
  expect(readdirSync(root)).toHaveLength(4);
  let found = 0;
  for (const folder of readdirSync(root)) {
    for (const account of ["alice", "bob"]) {
      if (!search(folder, account + " document")) continue;
      found++;
      expect(search(folder, account + " transcript")).toBeTruthy();
      expect(search(folder, account === "alice" ? "bob" : "alice")).toBe("");
      expect(search(folder, "Ambiguous")).toBe("");
    }
  }
  expect(found).toBe(2);
});

test("stored memory documents recover older project chats before and after import reconciliation", async () => {
  const { db, message, search, refresh } = fixture();
  const other = "00000000-0000-4000-8000-000000000002";
  await importProjects(db, [project, { ...project, uuid: other, name: "Orchard" }], "alice", false);
  const raw = { original_content: [{ type: "tool_result", meta: { "anthropic/memory.document": {
    path: `/projects/${uuid}/topics/plans.md`,
  } } }] };
  seed(db, () => {
    message("claude", "old", "Plant seeds", { tags: ["attachment:has"] });
    message("claude", "old", "Use compost", { role: "assistant", raw });
    for (let i = 0; i < 100; i++) message("chatgpt", String(i), "news-" + i);
    message("claude", "old", "wrong account", { account: "bob", role: "assistant", raw });
    message("claude", "conflict", "ambiguous", { role: "assistant", raw });
    message("claude", "conflict", "ambiguous", { raw: { content: [{ structured_content: { path_segments: [other] } }] } });
    message("claude", "recent", "New flowerbed", { role: "assistant", raw });
    message("claude", "declared", "conflicting tag", { role: "assistant", raw, tags: ["project:" + other] });
    message("claude", "missing", "unknown project", { role: "assistant", raw: { content: [{
      type: "tool_result", meta: { "anthropic/memory.document": { path: "/projects/00000000-0000-4000-8000-000000000003/doc" } },
    }] } });
  });
  const before = db.query("SELECT id, raw_data, content FROM events ORDER BY id").all();
  const projects = new Set([uuid, other]);
  const check = () => {
    expect(refresh()).toBe(true);
    for (const term of ["Plant seeds", "Use compost", "New flowerbed"]) {
      expect(search("garden", term)).toBeTruthy();
      expect(search("personal", term)).toBe("");
    }
    for (const folder of ["garden", "orchard", "personal"]) {
      expect(search(folder, "ambiguous")).toBe("");
      expect(search(folder, "wrong account")).toBe("");
      expect(search(folder, "unknown project")).toBe("");
      expect(search(folder, "conflicting tag")).toBe("");
    }
    expect(search("personal", "news-0")).toBeTruthy();
    expect(db.query("SELECT id, raw_data, content FROM events ORDER BY id").all()).toEqual(before);
  };
  check();
  expect(await reconcileProjectLinks(db, "alice", projects, true)).toMatchObject({ tagChanges: 3 });
  expect(await reconcileProjectLinks(db, "alice", projects, false)).toMatchObject({ tagChanges: 3 });
  check();
  expect(await reconcileProjectLinks(db, "alice", projects, false)).toMatchObject({ tagChanges: 0 });
  expect(db.query("SELECT tags FROM events WHERE conversation_id = 'declared'").get()).toEqual({ tags: JSON.stringify(["project:" + other]) });
});

test("late project imports recover old chats using only that account's known project IDs", async () => {
  const { db, message, search, refresh } = fixture();
  const foreign = "00000000-0000-4000-8000-000000000004";
  refresh();
  const raw = { content: [
    { type: "tool_result", meta: { "anthropic/memory.document": { path: `/projects/${uuid}/plan.md` } } },
    { structured_content: { path_segments: [foreign] } },
  ] };
  seed(db, () => {
    message("claude", "old", "Fruit trees", { role: "assistant", raw });
    for (let i = 0; i < 100; i++) message("chatgpt", String(i), "item-" + i);
    db.run("INSERT INTO contacts(id, display_name, hidden) VALUES(1, 'Alice', 1)");
    db.run("INSERT INTO identities(platform, platform_id, contact_id) VALUES('claude', 'a', 1)");
    message("claude", "hidden", "Private plan", { role: "assistant", raw, people: ["claude:a"] });
  });
  refresh();
  await importProjects(db, [project], "alice", false);
  await importProjects(db, [{ ...project, uuid: foreign, name: "Orchard" }], "bob", false);
  refresh();
  expect(search("garden", "Fruit trees")).toBeTruthy();
  expect(search("orchard", "Fruit trees")).toBe("");
  for (const folder of ["garden", "orchard", "personal"]) expect(search(folder, "Private plan")).toBe("");
});

test("personal keeps only the latest 100 chats, even after a rerun", () => {
  const { message, db, search, refresh } = fixture();
  seed(db, () => {
    for (let i = 0; i < 100; i++) message("chatgpt", String(i), "item-" + i);
  });
  refresh();
  expect(search("personal", "item-0")).toBeTruthy();
  message("chatgpt", "new", "Latest");
  refresh();
  expect(search("personal", "item-0")).toBe("");
  expect(search("personal", "Latest")).toBeTruthy();
});

test("refuses linked cache directories without writing through them or blocking other scopes", () => {
  const { root, app, refresh, search } = fixture();
  const target = join(root, "..", "outside");
  mkdirSync(target);
  const personal = join(root, "personal");
  mkdirSync(personal, { recursive: true });
  symlinkSync(target, join(personal, ".timeline"));
  saveMemoryNote(app, { project: "other", name: "note", title: "Note", kind: "topic", summary: "Available" });
  expect(() => refresh()).toThrow("Failed to refresh 1");
  expect(readdirSync(target)).toEqual([]);
  expect(search("other", "Available")).toBeTruthy();
  renameSync(join(personal, ".timeline"), join(personal, "user-link"));
  expect(refresh()).toBe(true);
});

test("new links move chats out of personal and metadata-only T3 changes retire old copies", async () => {
  const { root, db, message, refresh, search } = fixture();
  await importProjects(db, [project], "alice", false);
  message("claude", "plain", "Moving conversation");
  message("t3code", "thread", "Mobile chat", { raw: { workspace_root: join(root, "garden"), message_id: "turn" } });
  refresh();
  expect(search("personal", "Moving conversation")).toBeTruthy();
  expect(search("garden", "Mobile chat")).toBeTruthy();
  seed(db, () => {
    db.run("UPDATE events SET tags = ? WHERE source = 'claude' AND conversation_id = 'plain'", [JSON.stringify(["project:" + uuid])]);
    db.run("UPDATE events SET raw_data = ? WHERE source = 't3code'", [JSON.stringify({ workspace_root: join(root, "unrelated"), message_id: "turn" })]);
  });
  refresh();
  expect(search("personal", "Moving conversation")).toBe("");
  expect(search("garden", "Moving conversation")).toBeTruthy();
  expect(search("garden", "Mobile chat")).toBe("");
});

test("the scheduler worker exports on startup even with both job producers off", async () => {
  const { root, app, db } = fixture(true);
  saveMemoryNote(app, { project: "", name: "tea", title: "Tea", kind: "topic", summary: "Jasmine" });
  const worker = new Worker(join(import.meta.dir, "../scheduler/worker.ts"), {
    env: { ...process.env, TIMELINE_DB_PATH: db.filename },
  });
  try {
    worker.postMessage({
      type: "init", options: { workspaces: true },
      config: { database: { path: db.filename }, scheduler: { enabled: false }, inbox: { watch_enabled: false, sources: {} } },
    });
    const [message] = await once(worker, "message");
    expect(message.details.status).toBe("ready");
    const [published] = await once(worker, "message");
    expect(published).toEqual({ type: "workspaces", spaces: [{ folder: "personal", owner: "personal", title: "Personal chat" }] });
    const index = join(root, "personal/.timeline/memory/INDEX.md");
    expect(read(index)).toContain("Jasmine");
  } finally {
    expect((await gracefullyStopWorker(worker, 5000)).forced).toBe(false);
  }
});

test("a conflicting file cannot retain a hidden summary or overwrite user data", () => {
  const { app, root, refresh, search } = fixture();
  const note = { name: "first", title: "First", kind: "topic", summary: "Previous account note", project: "" };
  saveMemoryNote(app, note);
  refresh();
  const dir = join(root, "personal/.timeline/memory/account");
  chmodSync(dir, 0o700);
  const conflict = join(dir, "second.md");
  writeFileSync(conflict, "user-owned");
  deleteMemoryNote(app, "", "first");
  saveMemoryNote(app, { ...note, name: "second", summary: "Another note" });
  expect(() => refresh()).toThrow("Failed to refresh 1");
  expect(read(conflict)).toBe("user-owned");
  expect(search("personal", "Previous account note")).toBe("");
  expect(mode(dir)).toBe(0o500);
});

test("a rename cannot take another memory key or release the original to another account", async () => {
  const { root, db, app, refresh, message, search } = fixture();
  for (const key of ["garden", "patio"]) {
    saveMemoryNote(app, { project: key, name: "design", kind: "project", title: "Plans", summary: key + " notes" });
  }
  await importProjects(db, [project], "alice", false);
  message("t3code", "patio", "Patio thread", { raw: { workspace_root: join(root, "patio"), message_id: "one" } });
  refresh();
  await importProjects(db, [{ ...project, name: "Patio" }], "alice", false);
  await importProjects(db, [{ ...project, prompt_template: "Different account" }], "bob", false);
  refresh();
  expect(search("garden", "garden notes")).toBeTruthy();
  expect(search("garden", "patio notes")).toBe("");
  expect(search("patio", "patio notes")).toBeTruthy();
  expect(search("patio", "Patio thread")).toBeTruthy();
  const other = readdirSync(root).find((name) => name.startsWith("claude-"));
  if (!other) throw new Error("Missing separate project");
  expect(search(other, "Different account")).toBeTruthy();
  expect(search(other, "garden notes")).toBe("");
  expect(search(other, "patio notes")).toBe("");
});

test("a retired Claude project leaves its original memory folder and T3 chats intact", async () => {
  const { root, db, app, refresh, message, search } = fixture();
  saveMemoryNote(app, { project: "garden", name: "beds", kind: "topic", title: "Beds", summary: "Keep this note" });
  message("t3code", "new", "Keep this thread", { raw: { workspace_root: join(root, "garden") + "/", message_id: "turn" } });
  refresh();
  await importProjects(db, [project], "alice", false);
  message("claude", "old", "Project chat", { tags: ["project:" + uuid] });
  refresh();
  expect(search("garden", "Project chat")).toBeTruthy();
  db.run("UPDATE events SET source_deleted_observed_at = ? WHERE type = 'claude:project'", [date]);
  refresh();
  expect(readdirSync(root).sort()).toEqual(["garden", "personal"]);
  expect(search("garden", "Project chat")).toBe("");
  expect(search("garden", "Seasonal calendar")).toBe("");
  expect(search("garden", "Keep this note")).toBeTruthy();
  expect(search("garden", "Keep this thread")).toBeTruthy();
});

test("picks up edits and deletions before the last turn, skipping unrelated coding syncs", () => {
  const { root, db, refresh, message, search } = fixture();
  message("claude", "chat", "Old question");
  message("claude", "chat", "Some answer", { role: "assistant" });
  refresh();
  message("t3code", "coding", "Code", { raw: { workspace_root: join(root, "..", "code"), message_id: "turn" } });
  expect(refresh()).toBe(false);
  db.run("UPDATE events SET content = 'Corrected question' WHERE source_id = '1'");
  refresh();
  expect(search("personal", "Corrected question")).toBeTruthy();
  expect(search("personal", "Old question")).toBe("");
  db.run("UPDATE events SET source_deleted_observed_at = ? WHERE source_id = '1'", [date]);
  refresh();
  expect(search("personal", "Corrected question")).toBe("");
  expect(search("personal", "Some answer")).toBe("");
});
