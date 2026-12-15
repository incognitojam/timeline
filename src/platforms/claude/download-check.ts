import { constants } from "node:fs";
import { lstat, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

async function sample(id: string) {
  const dir = await mkdtemp(join(tmpdir(), "timeline-download-check-"));
  try {
    const name = `${id}.txt`;
    await writeFile(join(dir, name), `Timeline browser download test ${id}. You can delete this file.\n`);
    return (await Bun.$`zip -q - ${name}`.cwd(dir).quiet()).stdout;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function matches(path: string, bytes: Buffer) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== bytes.length) return false;
    const read = Buffer.alloc(bytes.length);
    return (await file.read(read)).bytesRead === bytes.length && read.equals(bytes);
  } finally {
    await file.close();
  }
}

export async function launchBrowser(url: string, signal: AbortSignal) {
  const child = Bun.spawn(["/usr/bin/open", "-g", url], { stdout: "ignore", stderr: "ignore", timeout: 4000, signal });
  if (await child.exited !== 0) throw new Error("Browser launch failed");
}

// The request supplies no URL, path or file contents. The browser is free to
// rename or unpack downloads, so leave its files alone even on success.
export async function checkBrowserDownload(
  signal: AbortSignal,
  downloads = join(homedir(), "Downloads"),
  openBrowser = launchBrowser,
  waitMs = 15000,
) {
  signal.throwIfAborted();
  const id = `Timeline-download-check-${crypto.randomUUID()}`;
  const name = `${id}.zip`;
  const path = join(downloads, name);
  const bytes = await sample(id);
  signal.throwIfAborted();
  const existing = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (existing) return "missing";
  let served = false;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      if (!["HEAD", "GET"].includes(request.method) || new URL(request.url).pathname !== `/${name}` || served) {
        return new Response(null, { status: 404 });
      }
      served = request.method === "GET";
      return new Response(new Uint8Array(bytes), { headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${name}"`,
        "Cache-Control": "no-store",
      } });
    },
  });
  try {
    signal.throwIfAborted();
    await openBrowser(new URL(name, server.url).href, signal);
    const deadline = performance.now() + waitMs;
    do {
      signal.throwIfAborted();
      if (served) {
        try {
          if (await matches(path, bytes)) return "verified";
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      if (performance.now() >= deadline) return served ? "missing" : "unrequested";
      await Bun.sleep(300);
    } while (true);
  } finally {
    await server.stop(true);
  }
}
