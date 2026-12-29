import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncSource } from "./sync";

const dir = mkdtempSync(join(tmpdir(), "inbox-sync-"));
const { PATH } = process.env;
afterEach(() => {
  process.env.PATH = PATH;
  rmSync(dir, { recursive: true, force: true });
});

test("a failed copy says which file for most sources, but never for bank statements", async () => {
  writeFileSync(join(dir, "rclone"), "#!/bin/sh\necho 'private-12345.csv: copy failed' >&2\nexit 3\n", { mode: 0o755 });
  process.env.PATH = `${dir}:${PATH}`;
  const run = (parser: string) => syncSource({ sources: {}, inbox_path: dir }, parser, { type: "rclone", remote: "demo:path", local: join(dir, parser), parser, account: "a" }, {});
  expect((await run("amex")).error).toContain("private-12345.csv");
  expect(await run("bank")).toMatchObject({ success: false, error: "rclone exited with code 3" });
});
