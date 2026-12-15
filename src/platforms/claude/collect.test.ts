import { afterEach, beforeEach, expect, test } from "bun:test";
import { link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { batchName, packBatch } from "./batch";
import { collectExport } from "./collect";
import { completeParts } from "./shared/parts";

let folder: string;
beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), "test-downloads-")); });
afterEach(async () => { await rm(folder, { recursive: true, force: true }); });

const parts = ["conversations", "projects"].map(category => ({
  filename: category + "-000.zip",
  url: "https://claude.ai/export/example/part/" + category,
}));
const request = { parts, source: "claude", account: "test", expires: Date.now() + 3600000 };
const manualRedirect = (url: string) => fetch(url, { redirect: "manual" });

test("one browser handoff per part creates the same batch as manual upload, preserving existing and numbered ZIPs", async () => {
  const first = parts[0].filename;
  const saved = join(folder, first);
  await writeFile(saved, "existing");
  const progress: number[] = [];
  const files: File[] = [];
  const launch = async (url: string) => {
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+$/);
    expect((await manualRedirect(url + "wrong")).status).toBe(404);
    const index = files.length;
    const part = parts[index];
    expect(progress.at(-1)).toBe(index);
    if (!index) await writeFile(join(folder, "conversations-000 (1).zip"), "before redirect");
    const response = await manualRedirect(url);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(part.url);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect((await manualRedirect(url)).status).toBe(404);
    const entry = index ? "projects/example.json" : "conversations.json";
    await Bun.write(join(folder, entry), index ? "{}" : "[" + " ".repeat(1024 * 1024) + "]");
    const bytes = (await Bun.$`zip -0 -q - ${entry}`.cwd(folder).quiet()).stdout;
    files.push(new File([new Uint8Array(bytes)], part.filename));
    await writeFile(join(folder, index ? part.filename : "conversations-000 (2).zip"), bytes);
  };
  const actual = join(folder, "actual.zip");
  const manual = join(folder, "manual.zip");
  const result = await collectExport(request, new AbortController().signal, async i => { progress.push(i); },
    async (filename, write) => { await write(actual); return filename; }, { folder, launch });
  expect(progress).toEqual([0, 1, 2]);
  expect(result).toBe(await batchName(files));
  await packBatch(files, manual);
  expect(Buffer.from(await Bun.file(actual).bytes()).equals(await Bun.file(manual).bytes())).toBe(true);
  expect(await Bun.file(saved).text()).toBe("existing");
  expect(await Bun.file(join(folder, "conversations-000 (1).zip")).text()).toBe("before redirect");
  expect(Buffer.from(await Bun.file(join(folder, "conversations-000 (2).zip")).bytes()).equals(await files[0].bytes())).toBe(true);
});

test.each(["old", "partial", "ambiguous", "symlink", "hardlink", "corrupt", "wrong category", "stop", "expired"])(
  "%s never publishes an import or opens the next part", async scenario => {
    const path = join(folder, parts[0].filename);
    const other = join(folder, "other");
    const stop = new AbortController();
    let opened = 0;
    let published = false;
    if (scenario === "old") await writeFile(path, "old");
    if (scenario === "partial") await writeFile(path + ".crdownload", "partial");
    const launch = async (url: string) => {
      opened++;
      await manualRedirect(url);
      await writeFile(other, "example");
      if (scenario === "ambiguous") {
        await writeFile(path, "one");
        await writeFile(join(folder, "conversations-000 (1).zip"), "two");
      }
      if (scenario === "symlink") await symlink(other, path);
      if (scenario === "hardlink") await link(other, path);
      if (scenario === "corrupt") await writeFile(path, "PK\x03\x04");
      if (scenario === "wrong category") await Bun.$`zip -q ${path} other`.cwd(folder);
      if (scenario === "stop") stop.abort();
    };
    const input = scenario === "expired" ? { ...request, expires: 0 } : request;
    const result = collectExport(input, stop.signal, async () => {}, async () => { published = true; },
      { folder, launch, waitMs: scenario === "old" ? 0 : 2000 });
    await expect(result).rejects.toThrow();
    expect(published).toBe(false);
    expect(opened).toBe(["partial", "expired"].includes(scenario) ? 0 : 1);
  },
);

test("a second copy of an earlier part arriving during a later download prevents publication", async () => {
  let index = 0;
  const launch = async (url: string) => {
    await manualRedirect(url);
    const entry = index ? "projects/example.json" : "conversations.json";
    await Bun.write(join(folder, entry), "[]");
    if (index) await writeFile(join(folder, "conversations-000 (1).zip"), "late");
    await Bun.$`zip -q ${parts[index++].filename} ${entry}`.cwd(folder);
  };
  const result = collectExport(request, new AbortController().signal, async () => {}, async () => {}, { folder, launch });
  await expect(result).rejects.toThrow("More than one");
});

test.each(["-1", " 2", "(1)"])("accepts a new numbered ZIP with suffix %s and leaves old files alone", async suffix => {
  const name = "conversations-000" + suffix + ".zip";
  const original = join(folder, parts[0].filename);
  await writeFile(original, "old");
  expect(completeParts([name])).toBe(false);
  const launch = async (url: string) => {
    await manualRedirect(url);
    await writeFile(join(folder, "conversations.json"), "[]");
    await Bun.$`zip -q ${name} conversations.json`.cwd(folder);
  };
  const result = await collectExport({ ...request, parts: [parts[0]] }, new AbortController().signal,
    async () => {}, async (_, write) => {
      const path = join(folder, "batch.zip");
      await write(path);
      return (await Bun.$`unzip -Z1 ${path}`.quiet()).text().trim();
    }, { folder, launch, waitMs: 3000 });
  expect(result).toBe(parts[0].filename);
  expect(await Bun.file(original).text()).toBe("old");
});

test.each(["conversations-000.zip.part", "conversations-000(1).zip.part"])(
  "a placeholder alongside %s waits only for its own partial download", async partial => {
    const launch = async (url: string) => {
      await manualRedirect(url);
      await writeFile(join(folder, parts[0].filename), "");
      await writeFile(join(folder, partial), "in progress");
    };
    const result = collectExport(request, new AbortController().signal, async () => {}, async () => {}, { folder, launch, waitMs: 0 });
    await expect(result).rejects.toThrow(partial === parts[0].filename + ".part" ? "No completed ZIP" : "More than one");
  },
);
