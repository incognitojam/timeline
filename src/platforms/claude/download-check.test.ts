import { expect, test } from "bun:test";
import { link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBrowserDownload } from "./download-check";

test("cancelling a download check closes its one-time link", async () => {
  const dir = await mkdtemp(join(tmpdir(), "browser-cancel-test-"));
  const controller = new AbortController();
  let link = "";
  try {
    const check = checkBrowserDownload(controller.signal, dir, async url => {
      link = url;
      controller.abort(new Error("cancelled"));
    });
    await expect(check).rejects.toThrow("cancelled");
    expect(link).toStartWith("http://127.0.0.1:");
    await expect(fetch(link)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the download check closes after launch failure and can wait for a browser to finish saving", async () => {
  const dir = await mkdtemp(join(tmpdir(), "browser-save-test-"));
  const signal = new AbortController().signal;
  let failedLink = "";
  try {
    await expect(checkBrowserDownload(signal, dir, async url => {
      failedLink = url;
      throw new Error("launch failed");
    })).rejects.toThrow("launch failed");
    await expect(fetch(failedLink)).rejects.toThrow();

    let save: Promise<void> | undefined;
    const result = await checkBrowserDownload(signal, dir, async url => {
      save = fetch(url).then(async response => {
        await writeFile(join(dir, new URL(url).pathname.slice(1)), await response.bytes());
      });
    });
    await save;
    expect(result).toBe("verified");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the download check serves one fresh ZIP on loopback and recognises only its exact bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "browser-download-test-"));
  const other = join(dir, "unrelated.zip");
  await writeFile(other, "unrelated");
  try {
    for (const mode of ["complete", "missing", "partial", "different", "renamed", "symlink", "hardlink", "unrequested"]) {
      const signal = new AbortController().signal;
      const verified = await checkBrowserDownload(signal, dir, async url => {
        const { hostname, pathname, origin } = new URL(url);
        expect(hostname).toBe("127.0.0.1");
        expect((await fetch(origin)).status).toBe(404);
        if (mode === "unrequested") return;
        expect((await fetch(url, { method: "HEAD" })).status).toBe(200);
        const response = await fetch(url);
        const name = pathname.slice(1);
        expect(response.headers.get("content-disposition")).toBe(`attachment; filename="${name}"`);
        const bytes = await response.bytes();
        expect((await fetch(url)).status).toBe(404);
        const path = join(dir, name);
        if (mode === "missing") return;
        if (mode === "symlink") {
          await symlink(other, path);
          return;
        }
        if (mode === "different") bytes[0] ^= 1;
        await writeFile(mode === "renamed" ? path + ".part" : path, mode === "partial" ? bytes.slice(0, -1) : bytes);
        if (mode === "hardlink") await link(path, path + ".copy");
        if (mode === "complete") await Bun.$`unzip -tqq ${path}`.quiet();
      }, 0).catch(error => {
        if (mode === "symlink" && error.code === "ELOOP") return "refused";
        throw error;
      });
      if (mode === "symlink") expect(verified).toBe("refused");
      else if (mode === "unrequested") expect(verified).toBe("unrequested");
      else expect(verified).toBe(mode === "complete" ? "verified" : "missing");
    }
    expect(await readFile(other, "utf8")).toBe("unrelated");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
