import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { batchName, InvalidClaudePart, packStaged, verifyPart } from "./batch";
import { launchBrowser } from "./download-check";
import { canonicalPart, type ClaudePart, completeParts, isDownloadLink } from "./shared/parts";

export const partWaitMs = 90_000;

export const collectionRequest = z.strictObject({
  source: z.string().min(1),
  account: z.string().trim().min(1),
  expires: z.number().int(),
  parts: z.array(z.strictObject({
    filename: z.string().max(64),
    url: z.string().max(2048).refine(isDownloadLink),
  })).min(1).max(32),
}).refine(({ parts }) => completeParts(parts.map(p => p.filename)) && new Set(parts.map(p => p.url)).size === parts.length);

type Collection = z.infer<typeof collectionRequest>;
const ambiguous = () => new InvalidClaudePart("More than one possible download. Select the ZIPs manually.");

function matchingNames(names: string[], filename: string) {
  const complete = names.filter(name => canonicalPart(name) === filename);
  const pending = names.filter(name => {
    const final = name.replace(/\.(crdownload|part|download)$/, "");
    return final !== name && canonicalPart(final) === filename;
  });
  return { complete, pending };
}

function newDownload(names: string[], filename: string, existing: Set<string>) {
  const { complete, pending } = matchingNames(names, filename);
  const fresh = complete.filter(name => !existing.has(name));
  // A browser can reserve the destination while it writes the adjacent .part.
  if (pending.length === 1 && fresh.length === 1 && pending[0] === fresh[0] + ".part") return;
  if (fresh.length + pending.length > 1) throw ambiguous();
  return fresh[0];
}

async function baseline(folder: string, filename: string) {
  const { complete, pending } = matchingNames(await readdir(folder), filename);
  if (pending.length) throw new InvalidClaudePart("A matching download is already in progress. Finish it and select the ZIPs manually.");
  return new Set(complete);
}

// open(1) receives a one-use loopback URL that redirects the browser to Claude.
async function downloadPart(
  part: ClaudePart, folder: string, signal: AbortSignal, launch: typeof launchBrowser, waitMs: number,
) {
  const existing = await baseline(folder, part.filename);
  const path = "/" + crypto.randomUUID();
  let requested = false;
  let ready = false;
  let failure: unknown;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (requested || request.method !== "GET" || new URL(request.url).pathname !== path || signal.aborted) {
        return new Response(null, { status: 404 });
      }
      requested = true;
      try {
        for (const prior of await baseline(folder, part.filename)) existing.add(prior);
        signal.throwIfAborted();
        ready = true;
      } catch (error) {
        failure = error;
        return new Response(null, { status: 409 });
      }
      return new Response(null, { status: 302, headers: {
        Location: part.url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      } });
    },
  });
  try {
    signal.throwIfAborted();
    await launch(new URL(path, server.url).href, signal);
    const file = await waitForPart(async () => {
      if (failure) throw failure;
      if (!ready) return;
      const name = newDownload(await readdir(folder), part.filename, existing);
      return name && join(folder, name);
    }, signal, waitMs);
    return { ...file, existing, filename: part.filename };
  } finally {
    await server.stop(true);
  }
}

async function waitForPart(candidate: () => Promise<string | undefined>, signal: AbortSignal, waitMs: number) {
  const until = performance.now() + waitMs;
  let previous = "";
  do {
    signal.throwIfAborted();
    const path = await candidate();
    if (path) {
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1) throw ambiguous();
      const stamp = JSON.stringify([path, info.dev, info.ino, info.size, info.ctimeMs]);
      if (info.size && previous === stamp) return { path, info };
      previous = stamp;
    } else {
      previous = "";
    }
    await Bun.sleep(400);
  } while (performance.now() < until);
  throw new InvalidClaudePart("No completed ZIP appeared. Check sign-in, save prompts and the Mac’s Downloads folder.");
}

async function snapshot(file: Awaited<ReturnType<typeof waitForPart>>, dest: string, signal: AbortSignal) {
  const input = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const check = async () => {
      const info = await input.stat();
      if (!info.isFile() || info.nlink !== 1 || info.dev !== file.info.dev || info.ino !== file.info.ino
        || info.size !== file.info.size || info.ctimeMs !== file.info.ctimeMs) throw ambiguous();
    };
    await check();
    const output = await open(dest, "wx");
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      for (let left = file.info.size; left > 0;) {
        signal.throwIfAborted();
        const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, left));
        if (!bytesRead) throw ambiguous();
        await output.writeFile(buffer.subarray(0, bytesRead));
        left -= bytesRead;
      }
    } finally {
      await output.close();
    }
    await check();
  } finally {
    await input.close();
  }
}

async function verifyDownload(path: string, name: string, signal: AbortSignal) {
  await verifyPart(path, name, signal);
  const category = name.split("-")[0];
  const pattern = category === "conversations" ? "*conversations.json" : category + "/*.json";
  const listing = Bun.spawn(["unzip", "-Z1", path, pattern], { signal, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if (await listing.exited !== 0) throw new InvalidClaudePart("ZIP contents don’t match the requested category.");
}

export async function collectExport<T>(
  request: Collection,
  signal: AbortSignal,
  progress: (index: number) => Promise<void>,
  publish: (filename: string, write: (path: string) => Promise<void>) => Promise<T>,
  { folder = join(homedir(), "Downloads"), launch = launchBrowser, waitMs = partWaitMs } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), `timeline-claude-${process.pid}-downloads-`));
  try {
    let budget = 128 * 1024 * 1024;
    const downloads: Awaited<ReturnType<typeof downloadPart>>[] = [];
    const staged: Parameters<typeof batchName>[0] = [];
    for (const [index, part] of request.parts.entries()) {
      signal.throwIfAborted();
      const name = part.filename;
      if (request.expires <= Date.now()) throw new InvalidClaudePart("These links have expired. Select downloaded ZIPs or request a new export.");
      await progress(index);
      const file = await downloadPart(part, folder, signal, launch, waitMs);
      budget -= file.info.size;
      if (budget < 0) throw new InvalidClaudePart("The export exceeds 128 MiB. Use the folder import.");
      const path = join(dir, name);
      await snapshot(file, path, signal);
      await verifyDownload(path, name, signal);
      downloads.push(file);
      const blob = Bun.file(path);
      staged.push({ name, size: blob.size, stream: () => blob.stream() });
    }
    await progress(staged.length);
    const filename = await batchName(staged);
    const names = await readdir(folder);
    for (const file of downloads) {
      const name = newDownload(names, file.filename, file.existing);
      if (!name || join(folder, name) !== file.path) throw ambiguous();
      const info = await lstat(file.path);
      if (info.ino !== file.info.ino || info.dev !== file.info.dev || info.ctimeMs !== file.info.ctimeMs) throw ambiguous();
    }
    signal.throwIfAborted();
    return await publish(filename, dest => packStaged(dir, staged.map(part => part.name).sort(), dest));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
