import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  describePayload,
  type PayloadManifest,
  readPayloadArchive,
  SIGNATURE_DOMAIN,
  signManifest,
} from "../tools/timeline-app/service-payload";

// TEST KEY ONLY: the RFC 8032 section 7.1 test 1 key pair, public and never used for releases.
const TEST_SEED = "nWGxne/9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A=";
const TEST_PUBLIC_KEY = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";
const COMMIT = "a".repeat(40);
const RELEASE = { version: "0.0.1-edge.105", build: 105, requiresAppBuild: 100, commit: COMMIT };

interface Entry {
  path: string;
  data?: string;
  type?: string;
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

// Writes headers directly, so tests can hold entries real tar tools would refuse to make.
function tar(entries: Entry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? "");
    const header = Buffer.alloc(512);
    header.write(entry.path, 0, "latin1");
    header.write(octal(0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(data.length, 12), 124);
    header.write(octal(0, 12), 136);
    header.write(entry.type ?? "0", 156);
    header.write("ustar\u000000", 257, "latin1");
    header.write("        ", 148);
    header.write(`${octal(header.reduce((sum, byte) => sum + byte, 0), 7)} `, 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function goodEntries(): Entry[] {
  return [
    { path: "payload.json", data: JSON.stringify({ build: 105, requiresAppBuild: 100 }) },
    { path: "version.json", data: JSON.stringify({ version: RELEASE.version, build: "105", commitFull: COMMIT }) },
    { path: "runtime/service.js", data: "console.log('service')\n" },
  ];
}

function archiveFile(entries: Entry[]): string {
  const directory = mkdtempSync(join(tmpdir(), "service-payload-"));
  const path = join(directory, `timeline-service-${RELEASE.version}.tar.gz`);
  writeFileSync(path, gzipSync(tar(entries)));
  return path;
}

describe("service payload archives", () => {
  test("lists the regular files", () => {
    const files = readPayloadArchive(gzipSync(tar(goodEntries())));
    expect([...files.keys()]).toEqual(["payload.json", "version.json", "runtime/service.js"]);
  });

  test("reads an archive made by the system tar as the workflow makes it", () => {
    const directory = mkdtempSync(join(tmpdir(), "service-payload-tar-"));
    mkdirSync(join(directory, "runtime"));
    writeFileSync(join(directory, "payload.json"), "{}");
    writeFileSync(join(directory, "runtime", "service.js"), "x");
    const made = Bun.spawnSync(["tar", "--format=ustar", "-cf", "-", "payload.json", "runtime/service.js"], { cwd: directory });
    expect(made.exitCode).toBe(0);
    expect([...readPayloadArchive(gzipSync(made.stdout)).keys()]).toEqual(["payload.json", "runtime/service.js"]);
  });

  for (const [name, entry, message] of [
    ["a symlink", { path: "link", type: "2" }, "not a regular file"],
    ["a hard link", { path: "hard", type: "1" }, "not a regular file"],
    ["a directory", { path: "runtime/", type: "5" }, "not a regular file"],
    ["an extended header", { path: "pax", type: "x", data: "30 path=../../evil.js\n" }, "not a regular file"],
    ["a parent path", { path: "../escape.js" }, "plain relative path"],
    ["an absolute path", { path: "/tmp/evil.js" }, "plain relative path"],
    ["native code", { path: "runtime/node_modules/x/index.js" }, "native code"],
    ["a dylib", { path: "lib/libvips.dylib" }, "native code"],
    ["a case-folded duplicate", { path: "Payload.json" }, "more than once"],
    ["a file named like a directory", { path: "Runtime" }, "both a file and a directory"],
    ["a file below a file", { path: "payload.json/x.js" }, "both a file and a directory"],
    ["native code in other case", { path: "lib/vec0.DYLIB" }, "native code"],
    ["node_modules in other case", { path: "runtime/Node_Modules/x.js" }, "native code"],
    ["the launcher's start count", { path: ".starts" }, "plain relative path"],
    ["the launcher's rejection marker", { path: ".Rejected" }, "plain relative path"],
    ["a non-ASCII name", { path: "\u212a.js" }, "plain relative path"],
  ] as const) {
    test(`refuses ${name}`, () => {
      expect(() => readPayloadArchive(gzipSync(tar([...goodEntries(), entry])))).toThrow(message);
    });
  }

  test("refuses an archive without an end marker", () => {
    const whole = tar(goodEntries());
    expect(() => readPayloadArchive(gzipSync(whole.subarray(0, whole.length - 1024)))).toThrow("end-of-archive");
  });
});

describe("service payload manifests", () => {
  test("describes the archive and its files", () => {
    const manifest = describePayload(archiveFile(goodEntries()), RELEASE);
    expect(manifest).toMatchObject({ kind: "timeline-service-payload", arch: "darwin-arm64", build: 105, requiresAppBuild: 100 });
    expect(manifest.archive.name).toBe("timeline-service-0.0.1-edge.105.tar.gz");
    expect(manifest.files.map((file) => file.path)).toEqual(["payload.json", "runtime/service.js", "version.json"]);
  });

  test("refuses a payload.json that disagrees with the release", () => {
    const entries = goodEntries();
    entries[0].data = JSON.stringify({ build: 105, requiresAppBuild: 1 });
    expect(() => describePayload(archiveFile(entries), RELEASE)).toThrow("payload.json says");
  });

  test("refuses a version.json from another commit", () => {
    const entries = goodEntries();
    entries[1].data = JSON.stringify({ version: RELEASE.version, build: "105", commitFull: "b".repeat(40) });
    expect(() => describePayload(archiveFile(entries), RELEASE)).toThrow("version.json says");
  });

  test("accepts a payload requiring its own build and refuses one requiring a newer app", () => {
    const entries = goodEntries();
    entries[0].data = JSON.stringify({ build: 105, requiresAppBuild: 105 });
    expect(describePayload(archiveFile(entries), { ...RELEASE, requiresAppBuild: 105 }).requiresAppBuild).toBe(105);
    for (const requiresAppBuild of [106, 0]) {
      expect(() => describePayload(archiveFile(goodEntries()), { ...RELEASE, requiresAppBuild })).toThrow("no newer than its own");
    }
  });
});

describe("service payload signatures", () => {
  // Swift verifies these exact bytes with CryptoKit (ServicePayloadInstallTests.swift).
  test("match the fixed vector the app checks", () => {
    const manifest = {
      kind: "timeline-service-payload",
      arch: "darwin-arm64",
      version: "0.0.1-edge.2",
      build: 2,
      requiresAppBuild: 1,
      commit: "0".repeat(40),
      archive: { name: "timeline-service-0.0.1-edge.2.tar.gz", size: 1, sha256: "0".repeat(64) },
      files: [],
    } satisfies PayloadManifest;
    const published = JSON.parse(signManifest(manifest, TEST_SEED, TEST_PUBLIC_KEY));
    expect(published.signature).toBe(
      "I3LXZK3naQaFUVM6qYcIfUCNlmryfRxE/KP8Y1tuSXalEFrKZCbVR/GlbGKFqRm9DP9uo9dSfxbI+NutWLGgBg==",
    );
    expect(published.manifest).toBe(
      "ewogICJraW5kIjogInRpbWVsaW5lLXNlcnZpY2UtcGF5bG9hZCIsCiAgImFyY2giOiAiZGFyd2luLWFybTY0IiwKICAidmVyc2lvbiI6ICIwLjAuMS1lZGdlLjIiLAogICJidWlsZCI6IDIsCiAgInJlcXVpcmVzQXBwQnVpbGQiOiAxLAogICJjb21taXQiOiAiMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMCIsCiAgImFyY2hpdmUiOiB7CiAgICAibmFtZSI6ICJ0aW1lbGluZS1zZXJ2aWNlLTAuMC4xLWVkZ2UuMi50YXIuZ3oiLAogICAgInNpemUiOiAxLAogICAgInNoYTI1NiI6ICIwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwIgogIH0sCiAgImZpbGVzIjogW10KfQo=",
    );
  });

  test("cover the domain-separated manifest bytes", () => {
    const keys = generateKeyPairSync("ed25519");
    const seed = keys.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64");
    const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    const manifest = describePayload(archiveFile(goodEntries()), RELEASE);
    const published = JSON.parse(signManifest(manifest, seed, publicKey));
    const bytes = Buffer.from(published.manifest, "base64");
    expect(JSON.parse(bytes.toString())).toEqual(manifest);
    const signature = Buffer.from(published.signature, "base64");
    const key = keys.publicKey;
    expect(verify(null, Buffer.concat([Buffer.from(SIGNATURE_DOMAIN), bytes]), key, signature)).toBe(true);
    expect(verify(null, bytes, key, signature)).toBe(false);
  });

  test("refuse a seed that does not match the key in Info.plist", () => {
    const plist = readFileSync(join(import.meta.dir, "../tools/timeline-app/Info.plist"), "utf8");
    const appKey = /<key>TimelineServicePayloadPublicKey<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
    expect(appKey).toBeDefined();
    const manifest = describePayload(archiveFile(goodEntries()), RELEASE);
    expect(() => signManifest(manifest, TEST_SEED, appKey ?? "")).toThrow("does not match");
  });

  test("refuse a secret that does not match the app's key", () => {
    const manifest = describePayload(archiveFile(goodEntries()), RELEASE);
    const otherKey = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    expect(() => signManifest(manifest, TEST_SEED, otherKey)).toThrow("does not match");
    expect(() => signManifest(manifest, "synthetic-invalid-secret", TEST_PUBLIC_KEY)).toThrow("32 bytes");
  });
});
