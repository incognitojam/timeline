import { existsSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const RESOURCE_ROOT_ENV = "TIMELINE_RESOURCE_ROOT";
// The bundle's bin directory. It differs from the resource root's sibling
// when the resource root is a service payload outside the app.
const BIN_DIR_ENV = "TIMELINE_BIN_DIR";

export function getPackagedResourceRoot(): string | null {
  const root = process.env[RESOURCE_ROOT_ENV];
  if (root === undefined) return null;
  if (root === "") {
    throw new Error(`${RESOURCE_ROOT_ENV} must not be empty`);
  }
  if (!isAbsolute(root)) {
    throw new Error(`${RESOURCE_ROOT_ENV} must be an absolute path: ${root}`);
  }
  if (!existsSync(root)) {
    throw new Error(`${RESOURCE_ROOT_ENV} does not exist: ${root}`);
  }
  return root;
}

function getPackagedBinDir(): string | null {
  if (!getPackagedResourceRoot()) return null;
  const binDir = process.env[BIN_DIR_ENV];
  if (!binDir || !isAbsolute(binDir)) {
    throw new Error(`${BIN_DIR_ENV} must be an absolute path when ${RESOURCE_ROOT_ENV} is set: ${binDir ?? "unset"}`);
  }
  return binDir;
}

// TimelineAgent counts a service payload's starts in this file and rejects the
// payload when too many pass without reaching this point (ServicePayload.swift).
export function markPackagedServiceHealthy(): void {
  const payload = getServicePayloadRoot();
  if (payload) rmSync(join(payload, ".starts"), { force: true });
}

function getServicePayloadRoot(): string | null {
  const resourceRoot = getPackagedResourceRoot();
  return resourceRoot && existsSync(join(resourceRoot, "payload.json")) ? resourceRoot : null;
}

function requirePackagedPath(path: string, label: string): string {
  if (!existsSync(path)) {
    throw new Error(`Packaged ${label} is missing: ${path}`);
  }
  return path;
}

export function getSchedulerWorkerPath(): string {
  const resourceRoot = getPackagedResourceRoot();
  if (resourceRoot) {
    return requirePackagedPath(
      join(resourceRoot, "runtime", "scheduler", "worker.js"),
      "scheduler worker",
    );
  }
  return fileURLToPath(new URL("./scheduler/worker.ts", import.meta.url));
}

// T3 stores this path across upgrades. A versioned service payload can be
// pruned after the next update, so always launch the installed app's copy.
export function t3AdapterPaths() {
  const bin = getPackagedBinDir();
  if (!bin) throw new Error("The T3 integration requires the installed app");
  return {
    command: requirePackagedPath(join(bin, "bun"), "Bun"),
    script: requirePackagedPath(join(bin, "../Resources/runtime/workspaces/t3-stdio.js"), "T3 adapter"),
  };
}

export function getDbPoolWorkerPath(): string | URL {
  const resourceRoot = getPackagedResourceRoot();
  if (resourceRoot) {
    return requirePackagedPath(
      join(resourceRoot, "runtime", "db", "pool-worker.js"),
      "database pool worker",
    );
  }
  return new URL("./db/pool-worker.ts", import.meta.url);
}

export function getPdfWorkerPath(): string | URL {
  const resourceRoot = getPackagedResourceRoot();
  if (resourceRoot) {
    return requirePackagedPath(
      join(resourceRoot, "runtime", "platforms", "bank", "pdf-worker.js"),
      "PDF statement worker",
    );
  }
  return new URL("./platforms/bank/pdf-worker.ts", import.meta.url);
}

export function getMonzoParserPath(): string {
  const resourceRoot = getPackagedResourceRoot();
  if (resourceRoot) {
    return requirePackagedPath(
      join(resourceRoot, "runtime", "platforms", "monzo", "parser.js"),
      "Monzo parser",
    );
  }
  return fileURLToPath(new URL("./platforms/monzo/parser.ts", import.meta.url));
}

function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function getMonzoAuthCommand(): string {
  const binDir = getPackagedBinDir();
  if (binDir) {
    const launcher = quoteShellArgument(join(binDir, "timeline-service"));
    // Authenticate with the payload's parser, not the bundle's.
    const payload = getServicePayloadRoot();
    return payload
      ? `TIMELINE_SERVICE_PAYLOAD=${quoteShellArgument(payload)} ${launcher} monzo auth`
      : `${launcher} monzo auth`;
  }
  return "bun run src/platforms/monzo/parser.ts auth";
}

export function findWebDistPath(): string | null {
  const resourceRoot = getPackagedResourceRoot();
  if (resourceRoot) {
    const packagedWeb = join(resourceRoot, "web");
    requirePackagedPath(join(packagedWeb, "index.html"), "web frontend");
    return packagedWeb;
  }

  const candidates = [
    join(process.cwd(), "web", "dist"),
    join(fileURLToPath(new URL("..", import.meta.url)), "web", "dist"),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "index.html"))) return candidate;
  }
  return null;
}

export function getPackagedVersionPath(): string | null {
  const resourceRoot = getPackagedResourceRoot();
  if (!resourceRoot) return null;
  return requirePackagedPath(join(resourceRoot, "version.json"), "version metadata");
}

export const GOOGLE_MESSAGES_STATE_DIR = "~/.local/share/timeline-gmessages";

export function getGoogleMessagesBinaryPath(): string {
  const binDir = getPackagedBinDir();
  if (binDir) {
    return requirePackagedPath(
      join(binDir, "timeline-gmessages"),
      "Google Messages sidecar",
    );
  }
  return `${GOOGLE_MESSAGES_STATE_DIR}/timeline-gmessages`;
}
