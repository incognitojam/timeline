import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashFile } from "../../inbox/tracker";
import { completeParts } from "./shared/parts";

export const batchPattern = /^claude-batch-[a-f0-9]{64}\.zip$/;

// Publish one ordinary inbox file so the watcher can never pick up half a batch.
// Normalise entry dates and order so repeated uploads have the same tracker hash.
export async function packBatch<T>(parts: File[], publish: (file: string, name: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), `timeline-claude-${process.pid}-batch-`));
  try {
    const names = parts.map(file => file.name).sort();
    if (!completeParts(names)) throw new Error("Invalid Claude export parts");
    for (const file of parts) {
      const path = join(dir, file.name);
      await Bun.write(path, file);
      await utimes(path, 946684800, 946684800);
    }
    const path = join(dir, "batch.zip");
    await Bun.$`zip -0 -X -q batch.zip ${names}`.cwd(dir).quiet();
    return await publish(path, `claude-batch-${await hashFile(path)}.zip`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function unpackBatch(path: string, run: (dir: string) => Promise<number>) {
  const listing = await Bun.$`unzip -Z1 ${path}`.quiet().nothrow();
  const names = listing.text().trimEnd().split("\n");
  if (listing.exitCode || !completeParts(names)) throw new Error("Invalid Claude export bundle");
  const dir = await mkdtemp(join(tmpdir(), `timeline-claude-${process.pid}-batch-`));
  try {
    // Only materialise known names as regular files, never restore archive paths.
    for (const name of names) {
      const result = await Bun.$`unzip -p ${path} ${name} > ${join(dir, name)}`.quiet().nothrow();
      if (result.exitCode) throw new Error(`Could not read ${name}`);
    }
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
