/**
 * Live Google Messages. With the source's `live` setting on, the worker keeps
 * one `timeline-gmessages serve` connected and stores messages as the phone
 * pushes them. Pushes never advance a conversation's cursor, so every pushed
 * message is also inside the window the next pass reads; the periodic sync
 * keeps running as the safety net for anything a push missed.
 *
 * Every Google request goes through one process: while `serve` runs, the
 * periodic sync and a conversation refresh run as commands over its
 * connection, and `dump` runs only while no `serve` exists. {@link runPass}
 * makes that choice, and the sidecar's session lock refuses a second process
 * regardless.
 *
 * ```
 * idle ──spawn──▶ starting ──"connected"──▶ connected
 *  ▲                 │                         │
 *  │                 └────────── exit ─────────┤
 *  │                                           ▼
 *  ├── after the restart delay ────────── crashed (delay doubles; resets once it stayed connected)
 *  └── never ──────────────────────────── repair needed (exit 3; until a pass succeeds, e.g. after pairing again)
 * ```
 */

import type { Database } from "bun:sqlite";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import { getDb, initDb } from "../../db/schema";
import type { LocalWorkGate } from "../../jobs/local-work";
import { cancelJob, enqueueJob, getJob } from "../../jobs/store";
import { backgroundCommand } from "../../lib/background-priority";
import type { OAuthAuthStatus } from "../../lib/oauth-tokens";
import { INTERRUPTED_SQL } from "../../shared/sync-outcome";
import type { LiveStatus } from "../../shared/live-status";
import { getSyncSourceRow, parseSyncSourceSettings } from "../../sync/config";
import { EVENT_SOURCE, importGoogleMessages } from "./parser";
import {
  type ConsumeRecords,
  EXIT_REPAIR_NEEDED,
  EXIT_PHONE_UNRESPONSIVE,
  existingMediaPath,
  type ResolvedConfig,
  resolveGoogleMessagesConfig,
  runDump,
  SESSION_FILE,
  type SidecarRequest,
  type SidecarRun,
} from "./sidecar";

/** sync_state row of the listener, apart from the cursors a pass rewrites. */
export const LIVE_STATE_KEY = `${EVENT_SOURCE}:live`;
/** Directory in the state dir that `serve` downloads pushed media into. */
export const LIVE_MEDIA_DIR = "media-live";

/** The running listener; set only in the worker while it is started. */
let active: GoogleMessagesLive | null = null;

type ConnectionState = Exclude<LiveStatus["state"], "repair_needed">;
type Transition = { state: LiveStatus["state"] | "stopped"; at: string };
const TRANSITION_LIMIT = 12;
const CATCH_UP_KEY = `catch-up:${EVENT_SOURCE}`;
const CATCH_UP_REASONS = new Set(["connected", "reconnected", "phone_responding", "gap", "push_failed", "push_overflow", "status_overflow"]);

function catchUpReason(value: unknown): string {
  return typeof value === "string" && CATCH_UP_REASONS.has(value) ? value : "unknown";
}

/** Timestamps are Unix ms except for the transition history used in run metadata. */
interface LiveState {
  /**
   * When serve reported the pairing rejected. Only a pass that completes
   * clears it: session.json is rewritten by every sidecar, so its timestamp
   * cannot tell a new pairing from an old one.
   */
  repairNeededAt?: number;
  /** The long poll can reconnect even while the phone is still unreachable. */
  phoneUnresponsiveSince?: number;
  connection?: { state: ConnectionState; since: number };
  transitions?: Transition[];
  /** Written on every reconcile, so a service that died leaves a stale row. */
  heartbeatAt?: number;
  lastPushAt?: number;
}

/** Without a heartbeat for this long, the listener is not running. */
const STALE_AFTER_MS = 3 * 60_000;

function liveState(appDb: Database): LiveState {
  return getSyncState<LiveState>(appDb, LIVE_STATE_KEY) ?? {};
}

function updateLiveState(appDb: Database, update: (state: LiveState) => LiveState): void {
  setSyncState(appDb, LIVE_STATE_KEY, update(liveState(appDb)));
}

export function liveSyncMetadata(jobId?: number | null, appDb = getAppStateDb()) {
  const job = jobId == null ? null : getJob(jobId, appDb);
  const { transitions, phoneUnresponsiveSince } = liveState(appDb);
  return {
    ...(job?.dedupeKey === CATCH_UP_KEY ? { catchUpReason: catchUpReason(job.payload.catchUpReason) } : {}),
    ...(phoneUnresponsiveSince !== undefined ? { phoneUnresponsive: true } : {}),
    ...(transitions?.length ? { connectionTransitions: transitions } : {}),
  };
}

function phoneTimedOut(appDb: Database): void {
  updateLiveState(appDb, state => ({ ...state, phoneUnresponsiveSince: state.phoneUnresponsiveSince ?? Date.now() }));
}

/** A phone timeout can also come from a standalone dump with no listener. */
export function readLiveStatus(appDb: Database = getAppStateDb(), now = Date.now()): LiveStatus | null {
  const state = liveState(appDb);
  const lastPushAt = state.lastPushAt === undefined ? null : new Date(state.lastPushAt).toISOString();
  if (state.repairNeededAt !== undefined) {
    // Shown, like the badge, only while live updates are wanted.
    if (liveAuthStatus(appDb) !== "needs-reauth") return null;
    return { state: "repair_needed", since: new Date(state.repairNeededAt).toISOString(), lastPushAt };
  }
  const { connection, heartbeatAt } = state;
  const listening = connection && heartbeatAt !== undefined && now - heartbeatAt <= STALE_AFTER_MS;
  if (state.phoneUnresponsiveSince !== undefined && !(listening && connection.state === "reconnecting")) {
    const last = appDb.query<{ finished_at: string }, [string]>(`
      SELECT finished_at FROM sync_log WHERE source = ? AND success = 1 AND skipped = 0
        AND finished_at IS NOT NULL AND NOT ${INTERRUPTED_SQL}
      ORDER BY started_at DESC, id DESC LIMIT 1
    `).get(EVENT_SOURCE);
    return {
      state: "phone_not_responding", since: new Date(state.phoneUnresponsiveSince).toISOString(), lastPushAt,
      lastSuccessAt: last ? last.finished_at.replace(" ", "T") + "Z" : null,
    };
  }
  if (!listening) return null;
  return { state: connection.state, since: new Date(connection.since).toISOString(), lastPushAt };
}

/** Whether the listener stopped because the pairing was rejected. */
export function isRepairNeeded(appDb: Database): boolean {
  return liveState(appDb).repairNeededAt !== undefined;
}

/** A full pass started after a stall can confirm recovery even if we missed the status. */
export function passSucceeded(appDb: Database, startedAt: number, fullPass: boolean): void {
  const state = liveState(appDb);
  const recovered = fullPass && state.phoneUnresponsiveSince !== undefined && startedAt >= state.phoneUnresponsiveSince;
  if (recovered) delete state.phoneUnresponsiveSince;
  const repaired = state.repairNeededAt !== undefined;
  if (repaired) delete state.repairNeededAt;
  if (!recovered && !repaired) return;
  setSyncState(appDb, LIVE_STATE_KEY, state);
  if (recovered) active?.passRecovered();
  if (repaired) void active?.reconcile();
}

function configuredSettings(appDb: Database): { enabled: boolean; settings: Record<string, unknown> } | null {
  const row = getSyncSourceRow(EVENT_SOURCE, appDb);
  return row ? { enabled: row.enabled !== 0, settings: parseSyncSourceSettings(row) } : null;
}

/** The sync dashboard's pairing badge: only the listener can tell it was rejected. */
export function liveAuthStatus(appDb: Database = getAppStateDb()): OAuthAuthStatus {
  const configured = configuredSettings(appDb);
  const live = configured?.enabled === true && configured.settings.live === true;
  return live && isRepairNeeded(appDb) ? "needs-reauth" : "connected";
}

// ---- one serve process ------------------------------------------------------

/** An async iterable fed line by line, for an importer consuming a pass. */
/** A queue with nothing in it, for a pass that never started. */
class LineQueueEnded implements AsyncIterable<string> {
  async *[Symbol.asyncIterator](): AsyncIterator<string> {}
}

class LineQueue implements AsyncIterable<string> {
  private readonly lines: string[] = [];
  private ended = false;
  private wake: (() => void) | null = null;

  push(line: string): void {
    this.lines.push(line);
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<string> {
    for (;;) {
      const line = this.lines.shift();
      if (line !== undefined) {
        yield line;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = null;
    }
  }
}

interface OpenPass {
  queue: LineQueue;
  finish: (failure: string | null, phoneUnresponsive?: boolean) => void;
}

interface ServeEvents {
  /** `first` marks this process's first "connected". */
  status: (proc: ServeProcess, status: string, reason: string | undefined, first: boolean) => void;
  push: (proc: ServeProcess, record: Record<string, unknown>) => void;
  exit: (proc: ServeProcess, code: number | null) => void;
}

const STATUSES = new Set(["connected", "reconnecting", "phone_not_responding", "phone_responding", "catch_up", "repair_needed"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class ServeProcess {
  readonly startedAt = Date.now();
  connectedAt: number | null = null;
  repairNeeded = false;
  stopRequested = false;
  /** Killed for a fault; whatever it prints from now on is ignored. */
  failed = false;
  hasExited = false;
  /** Settles true on the first "connected" status, false if serve exits first. */
  readonly connected: Promise<boolean>;
  readonly exited: Promise<number | null>;

  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly passes = new Map<string, OpenPass>();
  private nextPassId = 0;
  private settleConnected: (connected: boolean) => void = () => {};
  /** The last line of a failing exit, which carries the error and no content. */
  private lastFailure = "";

  constructor(
    readonly config: ResolvedConfig,
    readonly mediaDir: string,
    private readonly events: ServeEvents,
  ) {
    this.connected = new Promise((resolve) => {
      this.settleConnected = resolve;
    });
    const [command, ...args] = backgroundCommand([config.binary, "serve", "-media", mediaDir]);
    this.proc = spawn(command, args, { cwd: config.stateDir, stdio: ["pipe", "pipe", "pipe"] });
    // stderr carries pass logs that name conversations; keep only the fatal
    // line main() prints, whose level a conversation name cannot fake.
    createInterface({ input: this.proc.stderr }).on("line", (line) => {
      const fatal = line.replace(/\x1b\[[0-9;]*m/g, "").match(/^[A-Z][a-z]{2} +\d+ [\d:]{8} FTL Command failed (error=.*)$/);
      if (fatal?.[1]) this.lastFailure = fatal[1].slice(0, 500);
    });
    const stdout = createInterface({ input: this.proc.stdout, crlfDelay: Number.POSITIVE_INFINITY });
    stdout.on("line", (line) => this.dispatch(line));
    this.proc.stdin.on("error", () => {});
    // Finish once stdout has drained as well, so the last pushes and a pass's
    // end line are read; a descendant holding the pipe open gets 2 s.
    const drained = new Promise<void>((resolve) => stdout.on("close", resolve));
    this.exited = new Promise((resolve) => {
      const exited = (code: number | null) => {
        this.hasExited = true;
        void Promise.race([drained, Bun.sleep(2_000)]).then(() => resolve(code));
      };
      this.proc.on("error", () => exited(null));
      this.proc.on("exit", (code) => exited(code));
    });
    void this.exited.then((code) => {
      for (const pass of this.passes.values()) {
        pass.finish(`timeline-gmessages serve exited during the pass (code ${code})${this.lastFailure ? `: ${this.lastFailure}` : ""}`);
      }
      this.passes.clear();
      this.events.exit(this, code);
      this.settleConnected(false);
    });
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  get activePasses(): number {
    return this.passes.size;
  }

  get failureLine(): string {
    return this.lastFailure;
  }

  private send(command: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify(command)}\n`);
  }

  /** Lines that break the protocol are a bug on one side: stop serve rather than guess. */
  private protocolError(message: string): void {
    console.error(`[google-messages live] ${message}; stopping serve`);
    this.kill();
  }

  private dispatch(line: string): void {
    if (this.failed || line.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.protocolError("serve printed a line that is not JSON");
      return;
    }
    if (!isObject(value)) {
      this.protocolError("serve printed a line that is not an object");
      return;
    }
    if (typeof value.status === "string") {
      if (!STATUSES.has(value.status)) {
        this.protocolError("serve reported an unknown status");
        return;
      }
      const first = value.status === "connected" && this.connectedAt === null;
      if (first) {
        this.connectedAt = Date.now();
        this.settleConnected(true);
      }
      if (value.status === "repair_needed") this.repairNeeded = true;
      this.events.status(this, value.status, typeof value.reason === "string" ? value.reason : undefined, first);
      return;
    }
    if ("push" in value) {
      if (!isObject(value.push)) {
        this.protocolError("serve pushed a record that is not an object");
        return;
      }
      this.events.push(this, value.push);
      return;
    }
    if (typeof value.pass === "string") {
      // A cancelled pass can still print records after its caller left.
      const pass = this.passes.get(value.pass);
      if (!pass) return;
      if ("record" in value) {
        pass.queue.push(JSON.stringify(value.record));
      } else if (value.done === true) {
        pass.finish(null);
      } else if (typeof value.error === "string") {
        // Apply the timeout in stream order. A recovery may arrive while the importer drains.
        if (value.phone_unresponsive === true) {
          this.events.status(this, "phone_not_responding", undefined, false);
          pass.finish(null, true);
        } else {
          pass.finish(value.error);
        }
      } else {
        this.protocolError("serve ended a pass without a result");
      }
      return;
    }
    this.protocolError("serve printed an unknown line");
  }

  /** Run one pass over this connection; the result has the same shape as a dump's. */
  async pass<T>(request: SidecarRequest, consume: ConsumeRecords<T>): Promise<SidecarRun<T>> {
    if (request.signal?.aborted) return { failure: "The pass was cancelled before it started", result: await consume(new LineQueueEnded()) };
    if (this.hasExited) return { failure: "timeline-gmessages serve exited before the pass", result: await consume(new LineQueueEnded()) };
    const id = String(++this.nextPassId);
    const queue = new LineQueue();
    const ended = new Promise<Omit<SidecarRun<T>, "result">>((resolve) => {
      this.passes.set(id, {
        queue,
        finish: (failure, phoneUnresponsive) => {
          this.passes.delete(id);
          queue.end();
          resolve({ failure, phoneUnresponsive });
        },
      });
    });
    this.send({
      id,
      op: request.nativeId ? "refresh" : "pass",
      ...(request.nativeId ? { conversation: request.nativeId } : {}),
      cursors: request.cursors,
      ...(request.listUntil === undefined ? {} : { list_until: request.listUntil }),
      media: request.mediaDir,
      existing_media: existingMediaPath(request.mediaDir),
    });
    const cancel = () => this.send({ id, op: "cancel" });
    request.signal?.addEventListener("abort", cancel, { once: true });
    try {
      const result = await consume(queue);
      return { ...await ended, result };
    } catch (error) {
      cancel();
      throw error;
    } finally {
      request.signal?.removeEventListener("abort", cancel);
    }
  }

  /** Ask serve to stop: it cancels any pass, disconnects and saves the session. */
  interrupt(): void {
    this.stopRequested = true;
    this.proc.kill("SIGINT");
  }

  kill(): void {
    this.failed = true;
    this.proc.kill("SIGKILL");
  }
}

// ---- supervisor -------------------------------------------------------------

export interface LiveListenerOptions {
  /** The serial lane's gate: pushed batches are stored while holding it. */
  localWork: LocalWorkGate;
  appDb?: Database;
  /** Delay before restarting a serve that exited unexpectedly, doubling up to max. */
  restartDelayMs?: { initial: number; max: number };
  /** Staying connected this long resets the restart delay. */
  healthyAfterMs?: number;
  /** How often settings and the session file are re-checked. */
  reconcileEveryMs?: number;
  /** Pushed records are gathered this long before one import. */
  batchMs?: number;
  /** How long serve gets to exit after SIGINT before it is killed. */
  stopTimeoutMs?: number;
  /**
   * Runs a pass to catch up on what may have arrived unseen, no earlier than
   * `notBefore`; false when the request joined one already queued.
   */
  requestCatchUp?: (reason: string, notBefore: Date) => boolean;
  /** Re-evaluate the schedule after the persisted connection changes. */
  onConnectionChange?: () => void;
  /** Minimum spacing for repeated catch-ups during flapping. */
  catchUpSpacingMs?: number;
}

const DEFAULTS = {
  restartDelayMs: { initial: 5_000, max: 30 * 60_000 },
  healthyAfterMs: 10 * 60_000,
  reconcileEveryMs: 60_000,
  batchMs: 1_500,
  stopTimeoutMs: 15_000,
  // A full pass keeps the phone busy for 15-30 s; a flapping connection
  // should not turn that into a loop.
  catchUpSpacingMs: 5 * 60_000,
};

function queuedSync(appDb: Database, key: string) {
  return appDb.query<{ id: number; ready: number }, [string]>(`
    SELECT id, not_before <= datetime('now') AS ready
    FROM jobs WHERE kind = 'sync' AND dedupe_key = ? AND status = 'queued'
  `).get(key);
}

function enqueueCatchUp(appDb: Database, reason: string, notBefore: Date): boolean {
  if (queuedSync(appDb, `sync:${EVENT_SOURCE}`)?.ready) return false;
  // Its own key: a merge never moves not_before earlier, so sharing the
  // scheduler's would hold back a scheduled or manual sync.
  return !enqueueJob({
    kind: "sync", source: EVENT_SOURCE, dedupeKey: CATCH_UP_KEY, trigger: "scheduler",
    payload: { catchUpReason: reason }, notBefore: notBefore.getTime() > Date.now() ? notBefore : null,
  }, appDb).deduped;
}

async function dump<T>(config: ResolvedConfig, request: SidecarRequest, consume: ConsumeRecords<T>): Promise<SidecarRun<T>> {
  const run = await runDump(config, request, consume);
  if (run.phoneUnresponsive) phoneTimedOut(getAppStateDb());
  return run;
}

/**
 * Run a pass over the live connection when there is one, else as a one-shot
 * dump. This is the only place a pass chooses its process.
 */
export function runPass<T>(config: ResolvedConfig, request: SidecarRequest, consume: ConsumeRecords<T>): Promise<SidecarRun<T>> {
  return active ? active.runPass(config, request, consume) : dump(config, request, consume);
}

export class GoogleMessagesLive {
  private readonly localWork: LocalWorkGate;
  private readonly appDb: Database;
  private readonly restartDelay: { initial: number; max: number };
  private readonly healthyAfterMs: number;
  private readonly reconcileEveryMs: number;
  private readonly batchMs: number;
  private readonly stopTimeoutMs: number;
  private readonly requestCatchUp: (reason: string, notBefore: Date) => boolean;
  private readonly onConnectionChange?: () => void;
  private readonly catchUpSpacingMs: number;
  private lastCatchUpAt = Number.NEGATIVE_INFINITY;
  private lastRecoveryAt = Number.NEGATIVE_INFINITY;

  private started = false;
  private proc: ServeProcess | null = null;
  /** Dumps holding the session; serve never starts while one runs. */
  private dumping = 0;
  private delayMs = 0;
  private restartAt = 0;
  private reconcileTimer: Timer | null = null;
  private restartTimer: Timer | null = null;
  private reconciling = false;
  private spawned = 0;
  private readonly sweptMedia = new Set<string>();

  /** Latest conversation record per id from the current serve, as JSON. */
  private conversations = new Map<string, string>();
  private batch: string[] = [];
  private batchProc: ServeProcess | null = null;
  private batchTimer: Timer | null = null;
  private importing: Promise<void> = Promise.resolve();
  private unstored = 0;
  private dbReady = false;

  constructor(options: LiveListenerOptions) {
    this.localWork = options.localWork;
    this.appDb = options.appDb ?? getAppStateDb();
    this.restartDelay = options.restartDelayMs ?? DEFAULTS.restartDelayMs;
    this.healthyAfterMs = options.healthyAfterMs ?? DEFAULTS.healthyAfterMs;
    this.reconcileEveryMs = options.reconcileEveryMs ?? DEFAULTS.reconcileEveryMs;
    this.batchMs = options.batchMs ?? DEFAULTS.batchMs;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULTS.stopTimeoutMs;
    this.requestCatchUp = options.requestCatchUp ?? ((reason, at) => enqueueCatchUp(this.appDb, reason, at));
    this.onConnectionChange = options.onConnectionChange;
    this.catchUpSpacingMs = options.catchUpSpacingMs ?? DEFAULTS.catchUpSpacingMs;
  }

  start(): void {
    if (this.started) return;
    if (active) throw new Error("A Google Messages listener is already running");
    this.started = true;
    active = this;
    this.reconcileTimer = setInterval(() => void this.reconcile(), this.reconcileEveryMs);
    void this.reconcile();
  }

  /** Stop serve, store what it already pushed, and hand passes back to dump. */
  /** Stop within stopTimeoutMs overall: serve first, then what it pushed. */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    const deadline = Date.now() + this.stopTimeoutMs;
    try {
      if (this.reconcileTimer) clearInterval(this.reconcileTimer);
      if (this.restartTimer) clearTimeout(this.restartTimer);
      this.reconcileTimer = this.restartTimer = null;
      const proc = this.proc;
      if (proc) await this.stopProcess(proc, deadline - Date.now());
      this.flush();
      // A job that ignored its abort can hold the gate; the next pass reads
      // whatever is still waiting.
      if ((await Promise.race([this.importing, Bun.sleep(Math.max(0, deadline - Date.now())).then(() => "timeout")])) === "timeout") {
        console.error("[google-messages live] stopped before every pushed message was stored; the next pass reads them");
      }
      this.setConnection(null);
    } finally {
      if (active === this) active = null;
    }
  }

  /** Callbacks from timers and the child process must not throw: that ends the whole worker. */
  private guarded(what: string, work: () => void): void {
    try {
      work();
    } catch (error) {
      console.error(`[google-messages live] ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The serve process's id while one runs, for tests. */
  get servePid(): number | undefined {
    return this.proc?.pid;
  }

  /** Pushed messages received but not yet stored, for tests. */
  get unstoredPushes(): number {
    return this.unstored;
  }

  /** Resolves once every pushed record received so far is stored. */
  async idle(): Promise<void> {
    this.flush();
    await this.importing;
  }

  private desiredConfig(): ResolvedConfig | null {
    const configured = configuredSettings(this.appDb);
    if (!configured?.enabled || configured.settings.live !== true) return null;
    const config = resolveGoogleMessagesConfig(configured.settings);
    if (typeof config === "string") return null;
    try {
      accessSync(config.binary, constants.X_OK);
    } catch {
      return null;
    }
    if (!existsSync(join(config.stateDir, SESSION_FILE)) || isRepairNeeded(this.appDb)) return null;
    return config;
  }

  /** Record a change of connection state; null when no serve is wanted. */
  private setConnection(state: LiveStatus["state"] | null, current = liveState(this.appDb)): void {
    const now = Date.now();
    const stale = current.heartbeatAt === undefined || now - current.heartbeatAt > STALE_AFTER_MS;
    if (state === "live" && current.phoneUnresponsiveSince !== undefined) state = "phone_not_responding";
    const changed = (current.connection?.state ?? null) !== state;
    if (state === null || state === "repair_needed") {
      delete current.connection;
      delete current.heartbeatAt;
      if (state === "repair_needed") current.repairNeededAt = now;
    } else {
      current.heartbeatAt = now;
      if (changed) current.connection = { state, since: now };
    }
    if (changed) {
      const transition: Transition = { state: state ?? "stopped", at: new Date(now).toISOString() };
      current.transitions = [...(current.transitions ?? []), transition].slice(-TRANSITION_LIMIT);
    }
    setSyncState(this.appDb, LIVE_STATE_KEY, current);
    if (changed || (state !== null && stale)) {
      this.guarded("refreshing the sync schedule", () => this.onConnectionChange?.());
    }
  }

  /** Start or stop serve to match the settings; called on a timer and on settings changes. */
  async reconcile(): Promise<void> {
    if (!this.started || this.reconciling) return;
    this.reconciling = true;
    try {
      const want = this.desiredConfig();
      const proc = this.proc;
      const current = liveState(this.appDb);
      if (current.connection) this.setConnection(want || proc ? current.connection.state : null, current);
      if (proc) {
        const changed = want === null || want.binary !== proc.config.binary || want.stateDir !== proc.config.stateDir || want.account !== proc.config.account;
        // A pass in progress finishes first; the next reconcile stops serve.
        if (!changed || proc.stopRequested || proc.activePasses > 0) return;
        await this.stopProcess(proc);
      }
      // Checked again after any await: a dump may have started meanwhile.
      const next = this.desiredConfig();
      if (this.started && !this.proc && next && this.dumping === 0 && Date.now() >= this.restartAt) this.spawn(next);
    } catch (error) {
      // Such as an unwritable state directory: wait as after a crash.
      console.error(`[google-messages live] could not start serve: ${error instanceof Error ? error.message : String(error)}`);
      this.guarded("recording the failed start", () => this.setConnection("restarting"));
      this.scheduleRestart();
    } finally {
      this.reconciling = false;
    }
  }

  private scheduleRestart(): void {
    this.delayMs = this.delayMs === 0 ? this.restartDelay.initial : Math.min(this.restartDelay.max, this.delayMs * 2);
    this.restartAt = Date.now() + this.delayMs;
    if (!this.started) return;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => void this.reconcile(), this.delayMs);
  }

  private spawn(config: ResolvedConfig): void {
    // One directory per process, removed once its last batch is stored. What
    // a crash left behind is swept when the listener starts; the next pass
    // fetches those messages' media again.
    const root = join(config.stateDir, LIVE_MEDIA_DIR);
    if (!this.sweptMedia.has(root)) {
      rmSync(root, { recursive: true, force: true });
      this.sweptMedia.add(root);
    }
    const mediaDir = join(root, String(++this.spawned));
    mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
    this.conversations = new Map();
    this.setConnection("connecting");
    this.proc = new ServeProcess(config, mediaDir, {
      status: (proc, status, reason, first) => this.guarded("handling a status", () => this.onStatus(proc, status, reason, first)),
      push: (proc, record) => this.guarded("handling a push", () => this.onPush(proc, record)),
      exit: (proc, code) => this.onExit(proc, code),
    });
    console.log(`[google-messages live] started serve (pid ${this.proc.pid})`);
  }

  private async stopProcess(proc: ServeProcess, timeoutMs = this.stopTimeoutMs): Promise<void> {
    proc.interrupt();
    const timeout = Bun.sleep(Math.max(0, timeoutMs)).then(() => "timeout" as const);
    if ((await Promise.race([proc.exited, timeout])) === "timeout") {
      console.error("[google-messages live] serve did not stop in time; killing it");
      proc.kill();
      await proc.exited;
    }
  }

  private onStatus(proc: ServeProcess, status: string, reason: string | undefined, first: boolean): void {
    if (proc !== this.proc) return;
    console.log(`[google-messages live] ${status}${reason ? ` (${catchUpReason(reason)})` : ""}`);
    const current = liveState(this.appDb);
    if (status === "phone_not_responding") {
      current.phoneUnresponsiveSince ??= Date.now();
      this.setConnection(status, current);
      const queued = queuedSync(this.appDb, CATCH_UP_KEY);
      if (queued) cancelJob(queued.id, this.appDb);
    } else if (status === "phone_responding" && current.phoneUnresponsiveSince !== undefined) {
      delete current.phoneUnresponsiveSince;
      this.setConnection("live", current);
      this.catchUp("phone_responding");
    } else if (status === "connected") {
      // Only the first connection passes the sidecar's session readiness
      // check. A new process cannot report recovery for the old one's ping.
      if (first) delete current.phoneUnresponsiveSince;
      this.setConnection("live", current);
      if (first) this.catchUp("connected");
    } else if (status === "reconnecting") {
      this.setConnection(status, current);
    } else if (status === "catch_up" && current.phoneUnresponsiveSince === undefined) {
      // libgm also reports a gap just after the phone starts responding.
      if (reason === "gap" && Date.now() - this.lastRecoveryAt < this.catchUpSpacingMs) return;
      this.catchUp(catchUpReason(reason));
    }
  }

  passRecovered(): void {
    this.lastRecoveryAt = this.lastCatchUpAt = Date.now();
    if (liveState(this.appDb).connection?.state === "phone_not_responding") this.setConnection("live");
  }

  private catchUp(reason: string): void {
    const recovery = reason === "phone_responding";
    const at = Math.max(Date.now(), (recovery ? this.lastRecoveryAt : this.lastCatchUpAt) + this.catchUpSpacingMs);
    // A request that joined a queued pass is covered by it, so the next is not pushed back.
    if (this.requestCatchUp(reason, new Date(at))) this.lastCatchUpAt = at;
    if (recovery) this.lastRecoveryAt = Date.now();
  }

  private onExit(proc: ServeProcess, code: number | null): void {
    if (this.proc === proc) this.proc = null;
    this.guarded("handling serve's exit", () => this.afterExit(proc, code));
    if (this.started) void this.reconcile();
  }

  private afterExit(proc: ServeProcess, code: number | null): void {
    // Store what it pushed before it exited, then drop its media directory.
    this.flush(proc);
    this.importing = this.importing.then(() =>
      this.guarded("removing serve's media directory", () => rmSync(proc.mediaDir, { recursive: true, force: true })),
    );
    if (proc.repairNeeded || code === EXIT_REPAIR_NEEDED) {
      this.setConnection("repair_needed");
      console.error("[google-messages live] the pairing was rejected; serve stays stopped until a sync succeeds");
    } else if (code === EXIT_PHONE_UNRESPONSIVE) {
      phoneTimedOut(this.appDb);
      this.setConnection("restarting");
      this.scheduleRestart();
    } else if (proc.stopRequested) {
      console.log("[google-messages live] serve stopped");
      this.setConnection(null);
    } else {
      this.setConnection("restarting");
      if (proc.connectedAt !== null && Date.now() - proc.connectedAt >= this.healthyAfterMs) this.delayMs = 0;
      this.scheduleRestart();
      console.error(
        `[google-messages live] serve exited unexpectedly (code ${code})${proc.failureLine ? `: ${proc.failureLine}` : ""}; restarting in ${Math.round(this.delayMs / 1000)}s`,
      );
    }
  }

  private onPush(proc: ServeProcess, record: Record<string, unknown>): void {
    if (proc !== this.proc) return;
    if (this.batchProc !== proc) this.flush();
    this.batchProc = proc;
    if (record.kind === "conversation" && typeof record.id === "string") {
      this.conversations.set(record.id, JSON.stringify(record));
      return;
    }
    const conversation = typeof record.conversation_id === "string" ? this.conversations.get(record.conversation_id) : undefined;
    if (record.kind !== "message" || conversation === undefined) {
      // serve prints a message's conversation before it; anything else is a bug.
      console.error("[google-messages live] serve pushed a record without its conversation; restarting serve");
      proc.kill();
      return;
    }
    // Each message carries its conversation, so a batch boundary cannot split them.
    this.batch.push(conversation, JSON.stringify(record));
    this.unstored++;
    this.batchTimer ??= setTimeout(() => this.flush(), this.batchMs);
  }

  /** Queue the gathered batch for storing; with `only`, just when it came from that process. */
  private flush(only?: ServeProcess): void {
    const proc = this.batchProc;
    if (!proc || (only && proc !== only)) return;
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.batchTimer = null;
    const lines = this.batch;
    this.batch = [];
    this.batchProc = null;
    if (lines.length > 0) this.importing = this.importing.then(() => this.store(proc, lines));
  }

  private async store(proc: ServeProcess, lines: string[]): Promise<void> {
    const { config, mediaDir, startedAt } = proc;
    const messages = lines.length / 2;
    const options = { sourceAccount: config.account, importBatch: `${EVENT_SOURCE}-${config.account}-live-${startedAt}`, mediaDir };
    let failed = 0;
    try {
      await this.localWork.run(async () => {
        const db = getDb();
        try {
          if (!this.dbReady) {
            initDb(db);
            this.dbReady = true;
          }
          // One message at a time, each with its conversation: a bad record
          // costs only itself. An import is not a transaction and moves its
          // media files away, so a whole batch could not be retried.
          for (let i = 0; i < lines.length; i += 2) {
            await importGoogleMessages(db, lines.slice(i, i + 2), options).catch(() => failed++);
          }
        } finally {
          db.close();
        }
      });
      if (failed < messages) updateLiveState(this.appDb, (state) => ({ ...state, lastPushAt: Date.now() }));
    } catch {
      failed = messages;
    } finally {
      this.unstored -= messages;
    }
    if (failed > 0) {
      // The error can quote a record, so it stays out of the log, and serve
      // restarts so its first connect asks for a catch-up pass.
      console.error(`[google-messages live] could not store ${failed} of ${messages} pushed message(s); restarting serve`);
      if (this.proc === proc) proc.kill();
    }
  }

  /** {@link runPass} while the listener is started. */
  async runPass<T>(config: ResolvedConfig, request: SidecarRequest, consume: ConsumeRecords<T>): Promise<SidecarRun<T>> {
    const aborted = new Promise<"aborted">((resolve) => {
      if (request.signal?.aborted) resolve("aborted");
      request.signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
    });
    for (;;) {
      const proc = this.proc;
      if (!proc) break;
      const ready = proc.stopRequested ? false : await Promise.race([proc.connected, aborted]);
      if (ready === "aborted") return { failure: "The pass was cancelled before serve connected", result: await consume(new LineQueueEnded()) };
      if (ready && this.proc === proc && !proc.stopRequested) {
        if (proc.config.stateDir !== config.stateDir) break;
        return proc.pass(request, consume);
      }
      // Starting failed or serve is stopping: wait until its lock is released.
      const exit = await Promise.race([proc.exited, aborted]);
      if (exit === EXIT_PHONE_UNRESPONSIVE) {
        return { phoneUnresponsive: true, failure: null, result: await consume(new LineQueueEnded()) };
      }
      if (exit === "aborted") {
        return { failure: "The pass was cancelled before serve stopped", result: await consume(new LineQueueEnded()) };
      }
    }
    // No await between the check above and this: serve cannot start in between.
    this.dumping++;
    try {
      return await dump(config, request, consume);
    } finally {
      this.dumping--;
      void this.reconcile();
    }
  }
}
