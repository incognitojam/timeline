import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { completeParts } from "./shared/parts";

export const batchPattern = /^claude-batch-[a-f0-9]{64}\.zip$/;

export class InvalidClaudePart extends Error {}

export async function batchName(parts: Pick<File, "name" | "size" | "stream">[]) {
  const hash = new Bun.CryptoHasher("sha256");
  for (const file of [...parts].sort((a, b) => a.name < b.name ? -1 : 1)) {
    hash.update(`${file.name}:${file.size}:`);
    for await (const chunk of file.stream()) hash.update(chunk);
  }
  return `claude-batch-${hash.digest("hex")}.zip`;
}

export async function verifyPart(path: string, name: string, signal?: AbortSignal) {
  const check = Bun.spawn(["unzip", "-tqq", path], { stdin: "ignore", stdout: "ignore", stderr: "ignore", signal });
  if (await check.exited !== 0) throw new InvalidClaudePart(`Could not verify ${name}. Choose a complete ZIP download.`);
  await utimes(path, 946684800, 946684800);
}

export async function packStaged(dir: string, names: string[], destination: string) {
  await Bun.$`TZ=UTC zip -0 -X -q - ${names} > ${resolve(destination)}`.cwd(dir).quiet();
}

// Write the inbox's hidden staging file only after every download passes CRC
// checks. Stable ordering and timestamps keep the tracker hash reproducible.
export async function packBatch(parts: File[], destination: string) {
  const names = parts.map(file => file.name).sort();
  if (!completeParts(names)) throw new Error("Invalid Claude export parts");
  const dir = await mkdtemp(join(tmpdir(), `timeline-claude-${process.pid}-batch-`));
  try {
    for (const file of parts) {
      const path = join(dir, file.name);
      await Bun.write(path, file);
      await verifyPart(path, file.name);
    }
    await packStaged(dir, names, destination);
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
