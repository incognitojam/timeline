// Describes and signs a service payload archive for "Install Service Update…"
// (ServicePayloadInstall.swift checks the same rules on the Mac). It runs in a
// job that never ran `bun install` or the build, so it imports only node: modules
// and reads the archive in memory without extracting it.
import { createHash, createPrivateKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { gunzipSync } from "node:zlib";

export const PAYLOAD_KIND = "timeline-service-payload";
export const PAYLOAD_ARCH = "darwin-arm64";
// Prefixed to the manifest bytes before signing, so a payload signature can
// never pass for any other kind of signed message.
export const SIGNATURE_DOMAIN = "timeline-service-payload\n";
const PATH_COMPONENT = /^[A-Za-z0-9._@+-]+$/;
const NATIVE_FILE = /\.(node|dylib|so)(\.|$)/i;
// TimelineAgent keeps its trial state in these; a payload must not bring its own.
const RESERVED_NAMES = new Set([".starts", ".rejected"]);

export interface PayloadFile {
  path: string;
  size: number;
  sha256: string;
}

export interface PayloadManifest {
  kind: string;
  arch: string;
  version: string;
  build: number;
  requiresAppBuild: number;
  commit: string;
  archive: { name: string; size: number; sha256: string };
  files: PayloadFile[];
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function octal(field: Uint8Array, label: string): number {
  const text = Buffer.from(field).toString("latin1").replace(/[\0 ]+$/, "").replace(/^ +/, "");
  if (!/^[0-7]+$/.test(text)) throw new Error(`archive header has an invalid ${label}`);
  return Number.parseInt(text, 8);
}

function cString(field: Uint8Array): string {
  const end = field.indexOf(0);
  return Buffer.from(end === -1 ? field : field.subarray(0, end)).toString("latin1");
}

export function checkPayloadPath(path: string): void {
  const components = path.split("/");
  if (
    components.some((part) => part === "." || part === ".." || !PATH_COMPONENT.test(part)) ||
    RESERVED_NAMES.has(components[0].toLowerCase())
  ) {
    throw new Error(`archive path is not a plain relative path: ${JSON.stringify(path)}`);
  }
}

// Regular files of a gzipped POSIX ustar archive. Anything else (links,
// directories, extended headers, unsafe or duplicate paths) is refused.
export function readPayloadArchive(gzipped: Uint8Array): Map<string, Uint8Array> {
  const tar = gunzipSync(gzipped);
  const files = new Map<string, Uint8Array>();
  // Case-folded, as APFS compares names: every file, and every directory above one.
  const foldedFiles = new Set<string>();
  const foldedDirectories = new Set<string>();
  let offset = 0;
  for (;;) {
    if (offset + 512 > tar.length) throw new Error("archive ends without an end-of-archive marker");
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      if (!tar.subarray(offset).every((byte) => byte === 0)) throw new Error("archive has data after its end marker");
      if (tar.length - offset < 1024) throw new Error("archive end marker is truncated");
      break;
    }
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i];
    if (octal(header.subarray(148, 156), "checksum") !== sum) throw new Error("archive header checksum mismatch");
    if (Buffer.from(header.subarray(257, 265)).toString("latin1") !== "ustar\u000000") {
      throw new Error("archive is not POSIX ustar");
    }
    const type = header[156];
    const name = cString(header.subarray(0, 100));
    const prefix = cString(header.subarray(345, 500));
    const path = prefix ? `${prefix}/${name}` : name;
    if (type !== 0x30 && type !== 0) {
      throw new Error(`archive entry ${JSON.stringify(path)} is not a regular file (type ${String.fromCharCode(type)})`);
    }
    checkPayloadPath(path);
    const folded = path.toLowerCase();
    if (folded.split("/").includes("node_modules") || NATIVE_FILE.test(path)) {
      throw new Error(`archive holds native code, which stays in the app: ${path}`);
    }
    const parents = folded.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"));
    if (foldedFiles.has(folded) || foldedDirectories.has(folded) || parents.some((parent) => foldedFiles.has(parent))) {
      throw new Error(`archive holds ${path} more than once, or as both a file and a directory`);
    }
    foldedFiles.add(folded);
    for (const parent of parents) foldedDirectories.add(parent);
    const size = octal(header.subarray(124, 136), "size");
    const start = offset + 512;
    if (start + size > tar.length) throw new Error(`archive entry ${path} is truncated`);
    files.set(path, tar.subarray(start, start + size));
    offset = start + Math.ceil(size / 512) * 512;
  }
  return files;
}

export function describePayload(
  archivePath: string,
  release: { version: string; build: number; requiresAppBuild: number; commit: string },
): PayloadManifest {
  const name = basename(archivePath);
  if (name !== `timeline-service-${release.version}.tar.gz`) {
    throw new Error(`archive for ${release.version} must be named timeline-service-${release.version}.tar.gz: ${name}`);
  }
  if (!/^[0-9a-f]{40}$/.test(release.commit)) throw new Error(`commit must be a full SHA: ${release.commit}`);
  // Equal when this commit changed a native part: no app installs it, since a
  // payload must also be newer than the app, but it stays the newest published.
  if (!(release.requiresAppBuild > 0 && release.requiresAppBuild <= release.build)) {
    throw new Error(`a payload must require an app build no newer than its own: ${release.requiresAppBuild}`);
  }
  const archive = readFileSync(archivePath);
  const files = readPayloadArchive(archive);
  // The launcher and /api/health read these, so they must say what the manifest says.
  const json = (path: string): Record<string, unknown> => {
    const data = files.get(path);
    if (!data) throw new Error(`archive has no ${path}`);
    return JSON.parse(Buffer.from(data).toString("utf8"));
  };
  const payload = json("payload.json");
  if (payload.build !== release.build || payload.requiresAppBuild !== release.requiresAppBuild) {
    throw new Error(`payload.json says build ${payload.build} requiring ${payload.requiresAppBuild}`);
  }
  const version = json("version.json");
  if (version.version !== release.version || version.build !== String(release.build) || version.commitFull !== release.commit) {
    throw new Error(`version.json says ${version.version} build ${version.build} at ${version.commitFull}`);
  }
  if (!files.has("runtime/service.js")) throw new Error("archive has no runtime/service.js");
  return {
    kind: PAYLOAD_KIND,
    arch: PAYLOAD_ARCH,
    version: release.version,
    build: release.build,
    requiresAppBuild: release.requiresAppBuild,
    commit: release.commit,
    archive: { name, size: archive.length, sha256: sha256(archive) },
    files: [...files]
      .map(([path, data]) => ({ path, size: data.length, sha256: sha256(data) }))
      .sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
}

function privateKeyFromSeed(seed: string) {
  const bytes = Buffer.from(seed, "base64");
  if (bytes.length !== 32 || bytes.toString("base64") !== seed) {
    throw new Error("The service payload signing secret must be a base64 Ed25519 seed (32 bytes)");
  }
  return createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), bytes]),
    format: "der",
    type: "pkcs8",
  });
}

// The published service-payload.json: the exact manifest bytes the signature
// covers, so the app verifies them before parsing anything.
export function signManifest(manifest: PayloadManifest, seed: string, expectedPublicKey: string): string {
  const privateKey = privateKeyFromSeed(seed);
  const jwk = privateKey.export({ format: "jwk" });
  if (!jwk.x || Buffer.from(jwk.x, "base64url").toString("base64") !== expectedPublicKey) {
    throw new Error("The service payload signing secret does not match the public key embedded in the app");
  }
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const message = Buffer.concat([Buffer.from(SIGNATURE_DOMAIN), bytes]);
  const signature = sign(null, message, privateKey);
  if (!verify(null, message, privateKey, signature)) throw new Error("The new signature does not verify");
  return `${JSON.stringify({ manifest: bytes.toString("base64"), signature: signature.toString("base64") }, null, 2)}\n`;
}

function option(args: string[], name: string): string {
  const index = args.indexOf(name);
  const value = index === -1 ? undefined : args[index + 1];
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

if (import.meta.main) {
  const [command, archive, ...args] = process.argv.slice(2);
  if ((command !== "describe" && command !== "sign") || !archive) {
    throw new Error(
      "usage: service-payload.ts describe|sign <archive> --version V --build N --requires-app-build N --commit SHA [--public-key KEY --output FILE]",
    );
  }
  const build = (value: string) => {
    if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`not a build number: ${value}`);
    return Number(value);
  };
  const manifest = describePayload(archive, {
    version: option(args, "--version"),
    build: build(option(args, "--build")),
    requiresAppBuild: build(option(args, "--requires-app-build")),
    commit: option(args, "--commit"),
  });
  if (command === "describe") {
    console.log(JSON.stringify({ ...manifest, files: `${manifest.files.length} files` }, null, 2));
  } else {
    const seed = process.env.SERVICE_PAYLOAD_ED_PRIVATE_KEY;
    if (!seed) throw new Error("Signing requires SERVICE_PAYLOAD_ED_PRIVATE_KEY");
    writeFileSync(option(args, "--output"), signManifest(manifest, seed, option(args, "--public-key")));
  }
}
