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

export interface SidecarRun<T> {
  exitCode: number | null;
  stderrTail: string;
  result: T;
}

/**
 * Spawn the sidecar with the cursor map on stdin and stream its JSONL stdout
 * into `consume`, downloading attachments into `mediaDir`. If consuming
 * throws, the sidecar is killed so it cannot linger blocked on a full pipe.
 */
export async function runSidecar<T>(
  config: ResolvedConfig,
  cursors: Record<string, number>,
  listUntil: number | undefined,
  mediaDir: string,
  signal: AbortSignal | undefined,
  nativeId: string | undefined,
  consume: (lines: AsyncIterable<string>) => Promise<T>,
): Promise<SidecarRun<T>> {
  const scope = nativeId ? ["-conversation", nativeId] : ["-folder", "all"];
  const listUntilArgs = listUntil === undefined ? [] : ["-list-until", String(listUntil)];
  const [command, ...args] = backgroundCommand([config.binary, "dump", ...scope, "-cursors", "-", "-media", mediaDir, "-existing-media", join(mediaDir, "existing-media.json"), ...listUntilArgs]);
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
  signal?.addEventListener("abort", onAbort, { once: true });
  // A spawn failure surfaces via the "error" event; a write to its dead stdin
  // must not raise a second, unhandled one.
  proc.stdin.on("error", () => {});
  proc.stdin.end(JSON.stringify(cursors));

  try {
    const result = await consume(createInterface({ input: proc.stdout, crlfDelay: Number.POSITIVE_INFINITY }));
    const exitCode = await closed;
    if (spawnError) throw spawnError;
    return { exitCode, stderrTail, result };
  } catch (error) {
    proc.kill();
    await exited;
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
