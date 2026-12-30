/**
 * Running the paired `timeline-gmessages` sidecar (tools/timeline-gmessages),
 * which owns the Google session (`session.json` in the state directory).
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { getGoogleMessagesBinaryPath, GOOGLE_MESSAGES_STATE_DIR } from "../../runtime-paths";
import { expandPath } from "../../config";
import { backgroundCommand } from "../../lib/background-priority";
import { EVENT_SOURCE } from "./parser";

export const DEFAULT_STATE_DIR = GOOGLE_MESSAGES_STATE_DIR;
export const SESSION_FILE = "session.json";

export interface ResolvedConfig {
  account: string;
  binary: string;
  stateDir: string;
}

export function resolveGoogleMessagesConfig(config: Record<string, unknown> | undefined): ResolvedConfig | string {
  const account = typeof config?.account === "string" ? config.account.trim() : "";
  if (!account) return `Missing 'account' in ${EVENT_SOURCE} sync config`;
  const binary = expandPath(typeof config?.binary === "string" && config.binary !== "" ? config.binary : getGoogleMessagesBinaryPath());
  const stateDir = expandPath(typeof config?.state_dir === "string" && config.state_dir !== "" ? config.state_dir : DEFAULT_STATE_DIR);
  return { account, binary, stateDir };
}

/** Exit code of a sidecar whose pairing is gone (tools/timeline-gmessages/serve.go). */
export const EXIT_REPAIR_NEEDED = 3;
export const EXIT_PHONE_UNRESPONSIVE = 4;

/** One pass: every conversation that moved, or one native conversation. */
export interface SidecarRequest {
  cursors: Record<string, number>;
  listUntil?: number;
  /** Where attachments are downloaded; also holds `existing-media.json`. */
  mediaDir: string;
  nativeId?: string;
  signal?: AbortSignal;
}

export interface SidecarRun<T> {
  /** Why the pass did not complete, or null. */
  failure: string | null;
  phoneUnresponsive?: boolean;
  result: T;
}

export type ConsumeRecords<T> = (lines: AsyncIterable<string>) => Promise<T>;

export const existingMediaPath = (mediaDir: string) => join(mediaDir, "existing-media.json");

/**
 * Run a pass as a one-shot `dump` with the cursor map on stdin, streaming its
 * JSONL stdout into `consume`. If consuming throws, the sidecar is killed so
 * it cannot linger blocked on a full pipe.
 */
export async function runDump<T>(config: ResolvedConfig, request: SidecarRequest, consume: ConsumeRecords<T>): Promise<SidecarRun<T>> {
  const { cursors, listUntil, mediaDir, nativeId, signal } = request;
  const scope = nativeId ? ["-conversation", nativeId] : ["-folder", "all"];
  const listUntilArgs = listUntil === undefined ? [] : ["-list-until", String(listUntil)];
  const [command, ...args] = backgroundCommand([config.binary, "dump", ...scope, "-cursors", "-", "-media", mediaDir, "-existing-media", existingMediaPath(mediaDir), ...listUntilArgs]);
  const proc = spawn(command, args, {
    cwd: config.stateDir,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderrTail = "";
  proc.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4_000);
  });
  let spawnError: Error | null = null;
  // "close" waits for stdio to drain (the normal path); "exit" fires as soon
  // as the process is gone, which is all the kill path can rely on — a
  // descendant could keep the pipe open.
  const closed = new Promise<number | null>((resolve) => {
    proc.on("error", (error) => {
      spawnError = error;
      resolve(null);
    });
    proc.on("close", resolve);
  });
  const exited = new Promise<void>((resolve) => {
    proc.on("error", () => resolve());
    proc.on("exit", () => resolve());
  });
  const onAbort = () => proc.kill();
  if (signal?.aborted) onAbort();
  signal?.addEventListener("abort", onAbort, { once: true });
  // A spawn failure surfaces via the "error" event; a write to its dead stdin
  // must not raise a second, unhandled one.
  proc.stdin.on("error", () => {});
  proc.stdin.end(JSON.stringify(cursors));

  try {
    const result = await consume(createInterface({ input: proc.stdout, crlfDelay: Number.POSITIVE_INFINITY }));
    const exitCode = await closed;
    if (spawnError) throw spawnError;
    if (exitCode === EXIT_PHONE_UNRESPONSIVE) return { phoneUnresponsive: true, failure: null, result };
    return { failure: exitCode === 0 ? null : `timeline-gmessages exited with code ${exitCode}: ${stderrTail.trim()}`, result };
  } catch (error) {
    proc.kill();
    await exited;
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
