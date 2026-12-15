import { z } from "zod";
import { join, relative } from "node:path";
import type { Database } from "../../db/sqlite";
import { createBoundedWriter } from "../../db/bounded-writes";

const timestamp = z.string().refine((s) => Number.isFinite(Date.parse(s)), "Invalid memory timestamp");
export const memorySchema = z.object({
  account_uuid: z.string().min(1),
  conversations_memory: z.string().nullish(),
  project_memories: z.record(z.string().uuid(), z.string()),
  memory_files: z.array(z.object({ path: z.string().startsWith("/"), content: z.string(), updated_at: timestamp }).passthrough()),
}).passthrough();

// Refuse unknown layouts so the inbox cannot archive a renamed file list as summaries alone.
export const summaryOnlySchema = memorySchema.extend({
  conversations_memory: z.string().refine((summary) => summary.trim().length > 0),
  memory_files: z.undefined().optional(),
}).strict();

const splitSummary = memorySchema.pick({ account_uuid: true, project_memories: true }).extend({
  conversations_memory: z.string(),
}).strict();
const splitFiles = z.object({ account_uuid: memorySchema.shape.account_uuid, memory_files: z.array(z.unknown()) }).strict();

export function memoryEntries(entries: string[]) {
  if (new Set(entries).size !== entries.length) throw new Error("Duplicate Claude memory ZIP entry");
  const files = entries.filter((name) => !name.endsWith("/") && !name.startsWith("__MACOSX/") && !/(^|\/)\.DS_Store$/.test(name));
  const summary = files.find((name) => /^memories\/[^/]+\.json$/.test(name));
  if (!summary) throw new Error("Missing Claude memory account file");
  const stem = summary.slice(0, -5);
  const nested = stem + "/memory_files.json";
  if (files.length !== 1 && !(files.length === 2 && files.includes(nested))) {
    throw new Error("Unexpected or duplicate Claude memory files");
  }
  return { summary, account: stem.slice("memories/".length), nested: files.length === 2 ? nested : undefined };
}

export async function readMemoryExport(entries: ReturnType<typeof memoryEntries>, read: (name: string) => Promise<unknown>) {
  const value = await read(entries.summary);
  const account = memorySchema.pick({ account_uuid: true }).safeParse(value);
  if (!account.success || account.data.account_uuid !== entries.account) {
    throw new Error("Claude memory filename does not match account");
  }
  if (!entries.nested) return account.data;
  const summary = splitSummary.safeParse(value);
  if (!summary.success) throw new Error("Invalid Claude account summary or conflicting inline memory files.");
  const files = splitFiles.safeParse(await read(entries.nested));
  if (!files.success) throw new Error("Invalid Claude memory_files.json. Expected an account ID and a list of files.");
  if (files.data.account_uuid !== summary.data.account_uuid) throw new Error("Claude memory accounts do not match");
  return { ...summary.data, ...files.data };
}

export async function importMemories(db: Database, root: string, files: string[], account: string, dryRun: boolean): Promise<{ accountUuid: string; added: number; otherAccountMemories: number; changed: number; present: number; skipped: number }> {
  const writer = createBoundedWriter(db);
  let added = 0;
  let otherAccountMemories = 0;
  const otherAccount = db.prepare("SELECT 1 FROM events WHERE source = 'claude' AND source_id = ? AND source_account != ? LIMIT 1");
  let changed = 0;
  let present = 0;
  let skipped = 0;
  const entries = memoryEntries(files.map((file) => relative(root, file)));
  const value = await readMemoryExport(entries, (name) => Bun.file(join(root, name)).json());
  const memory = !("memory_files" in value) ? summaryOnlySchema.parse(value) : memorySchema.parse(value);
  const paths = new Set<string>();
  const records = [
    { id: "memory:0", content: memory.conversations_memory, timestamp: null as string | null, raw: { account_uuid: memory.account_uuid, conversations_memory: memory.conversations_memory } },
    ...Object.entries(memory.project_memories).map(([project, content]) => ({ id: `memory:project:${project}`, content, timestamp: null as string | null, raw: { account_uuid: memory.account_uuid, project_uuid: project, content } })),
    ...(memory.memory_files ?? []).map((file) => {
      if (paths.has(file.path)) throw new Error("Duplicate Claude memory file path");
      paths.add(file.path);
      return { id: `memory:file:${file.path}`, content: file.content, timestamp: file.updated_at, raw: { ...file, account_uuid: memory.account_uuid } };
    }),
  ];
  for (const record of records) {
    const content = record.content;
    if (!content?.trim()) { skipped++; continue; }
    if (otherAccount.get(record.id, account)) otherAccountMemories++;
    const stored = db.prepare("SELECT id, content, raw_data, timestamp FROM events WHERE source = 'claude' AND source_account = ? AND source_id = ?").get(account, record.id) as { id: number; content: string; raw_data: string; timestamp: string | null } | null;
    if (!stored) added++;
    else if (stored.content !== content || (record.timestamp !== null && stored.timestamp !== record.timestamp)) changed++;
    else { present++; continue; }
    if (dryRun) continue;
    const raw = JSON.stringify(record.raw);
    await writer.add(() => {
      if (stored) {
        db.prepare("INSERT INTO event_versions (event_id, observed_at, source_edited_at, raw_data) VALUES (?, ?, ?, ?)").run(stored.id, new Date().toISOString(), stored.timestamp, stored.raw_data);
        db.prepare("UPDATE events SET content = ?, raw_data = ?, timestamp = ? WHERE id = ?").run(content, raw, record.timestamp ?? stored.timestamp, stored.id);
      } else {
        db.prepare("INSERT INTO events (source, source_id, source_account, type, timestamp, title, content, raw_data, import_batch) VALUES ('claude', ?, ?, 'claude:memory', ?, 'Claude Memory', ?, ?, ?)").run(record.id, account, record.timestamp, content, raw, `claude-${Date.now()}`);
      }
    }, raw.length * 2);
  }
  await writer.flush();
  return { accountUuid: memory.account_uuid, added, otherAccountMemories, changed, present, skipped };
}
