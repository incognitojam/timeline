import { describe, expect, test } from "bun:test";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");

async function runSuite(
  args: string[],
  options: {
    fail?: string;
    requireOverlap?: boolean;
    ignoreSnapshots?: boolean;
    ci?: boolean;
    /** What `findmnt` reports for /dev/shm; omitted, there is no /dev/shm. */
    memory?: { options?: string; gib: number };
    /** Whether Bun's parallel workers fail to start, as in Codex's sandbox. */
    workersBlocked?: boolean;
    /** Sent to the runner alone, or to its whole process group as a terminal does. */
    interrupt?: { signal: NodeJS.Signals; to: "runner" | "group"; during?: "probe" | "backend" };
  } = {},
) {
  const scratch = join(repoRoot, ".scratch");
  const ignored = Bun.spawnSync(["git", "check-ignore", "-q", ".scratch"], { cwd: repoRoot });
  if (ignored.exitCode !== 0) throw new Error(".scratch must be ignored before running runner tests");
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, "test-runner-fixture-"));
  const trace = join(directory, "trace.jsonl");
  const stub = join(directory, "command.ts");
  try {
    mkdirSync(join(directory, "web"));
    mkdirSync(join(directory, "scripts"));
    mkdirSync(join(directory, "bin"));
    mkdirSync(join(directory, "tools", "timeline-gmessages"), { recursive: true });
    writeFileSync(stub, `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [command, ...args] = process.argv.slice(2);
const inWeb = process.cwd().endsWith("/web");
let step = command;
if (command === "bun") {
  if (args[0] === "install") step = inWeb ? "install-web" : "install-root";
  else if (args[0] === "test") step = args.includes("./scripts/") ? "scripts" : "backend";
  else if (args[1] === "test:run") step = "frontend";
  else if (args[1] === "build") step = "build";
  else step = args[1];
} else if (command === "bunx") {
  step = args[0] === "tsc" ? (inWeb ? (args.includes("e2e/tsconfig.json") ? "types-e2e" : "types-web") : "types-root")
    : args[1] === "install" ? "browser-install" : "browser-native";
}
const trace = process.env.RUNNER_TEST_TRACE;
const run = ["backend", "scripts"].includes(step)
  ? { pid: process.pid, tmpdir: process.env.TMPDIR, fullQueryPlans: process.env.TIMELINE_QUERY_PLAN_FULL_SUITE } : {};
const record = (state) => appendFileSync(trace, JSON.stringify({ step, state, args, ...run }) + "\\n");
const recordings = process.env.TIMELINE_QUERY_PLAN_RECORDINGS;
if (step === "backend" && recordings) writeFileSync(join(recordings, "example.json"), "{}");
record("start");
if (step === process.env.RUNNER_TEST_HOLD) await Bun.sleep(30_000);
if (step === "backend" && process.env.RUNNER_TEST_REQUIRE_OVERLAP === "1") {
  const deadline = Date.now() + 3000;
  while (!readFileSync(trace, "utf8").includes('"step":"frontend"')) {
    if (Date.now() > deadline) throw new Error("frontend did not start alongside backend");
    await Bun.sleep(2);
  }
}
if (step === process.env.RUNNER_TEST_FAIL) {
  console.error("synthetic failure: " + step);
  process.exit(23);
}
await Bun.sleep(10);
record("end");
`);
    for (const command of ["bun", "bunx", "go", "actionlint"]) {
      writeFileSync(join(directory, "bin", command), [
        "#!/usr/bin/env bash",
        'if [ "${PWD##*/}" = parallel-probe ]; then',
        `  if [ "$RUNNER_TEST_HOLD" = probe ]; then echo '{"step":"probe","state":"start","args":[]}' >> "$RUNNER_TEST_TRACE"; exec sleep 30; fi`,
        '  exit "$RUNNER_TEST_PROBE_EXIT"',
        "fi",
        // Creating the run directory is part of what the runner's tests check.
        `if [ "$1" = src/testing/run-directories.ts ]; then exec "$RUNNER_TEST_BUN" "${repoRoot}/$1" "\${@:2}"; fi`,
        `exec "$RUNNER_TEST_BUN" "$RUNNER_TEST_STUB" ${command} "$@"`,
      ].join("\n"), { mode: 0o755 });
    }
    writeFileSync(join(directory, "bin", "brew"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
    const { memory } = options;
    writeFileSync(join(directory, "bin", "findmnt"), [
      "#!/usr/bin/env bash",
      memory ? `echo "tmpfs ${memory.options ?? "rw,nosuid,nodev"} ${memory.gib * 2 ** 30}"` : "exit 1",
    ].join("\n"), { mode: 0o755 });
    // Toolchain checks have their own tests; the stubbed commands report no versions.
    writeFileSync(join(directory, "scripts", "toolchain.sh"), [
      "require_pinned_bun() { :; }",
      "require_tools() { :; }",
    ].join("\n"));
    writeFileSync(join(directory, "scripts", "test-browser.sh"), [
      "#!/usr/bin/env bash",
      'exec "$RUNNER_TEST_BUN" "$RUNNER_TEST_STUB" browser "$@"',
    ].join("\n"), { mode: 0o755 });
    const interruptedStep = options.interrupt && (options.interrupt.during ?? "backend");
    const child = Bun.spawn(["bash", join(repoRoot, "test.sh"), ...args], {
      cwd: directory,
      env: {
        ...process.env,
        CI: options.ci ? "1" : "",
        PATH: `${join(directory, "bin")}:/usr/bin:/bin`,
        RUNNER_TEST_BUN: process.execPath,
        RUNNER_TEST_STUB: stub,
        RUNNER_TEST_TRACE: trace,
        RUNNER_TEST_REQUIRE_OVERLAP: options.requireOverlap ? "1" : "0",
        RUNNER_TEST_PROBE_EXIT: options.workersBlocked ? "1" : "0",
        RUNNER_TEST_HOLD: interruptedStep ?? "",
        RUNNER_TEST_FAIL: options.fail ?? "",
        PLAYWRIGHT_IGNORE_SNAPSHOTS: options.ignoreSnapshots ? "1" : "0",
      },
      stdout: "pipe",
      stderr: "pipe",
      detached: options.interrupt?.to === "group",
    });
    if (options.interrupt) {
      while (!existsSync(trace) || !readFileSync(trace, "utf8").includes(`"step":"${interruptedStep}"`)) {
        if (child.exitCode !== null) throw new Error(`Runner stopped before its ${interruptedStep} step: ${await new Response(child.stdout).text()}`);
        await Bun.sleep(2);
      }
      process.kill(options.interrupt.to === "group" ? -child.pid : child.pid, options.interrupt.signal);
    }
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const records = Bun.file(trace).size === 0 ? [] : readFileSync(trace, "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as {
        step: string; state: string; args: string[]; pid?: number; tmpdir?: string; fullQueryPlans?: string;
      });
    return { exitCode, output: stdout + stderr, records };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Whether the runner can really use /dev/shm once the fixture reports room there. */
function sharedMemoryUsable(): boolean {
  try {
    accessSync("/dev/shm", constants.W_OK);
    const { bavail, bsize } = statfsSync("/dev/shm");
    return bavail * bsize > 2 ** 20;
  } catch {
    return false;
  }
}

describe("test suite runner", () => {
  test("overlaps independent unit checks and executes every check", async () => {
    const result = await runSuite(["unit"], { requireOverlap: true });
    expect(result.exitCode).toBe(0);
    expect(result.records.filter((record) => record.state === "end").map((record) => record.step).sort())
      .toEqual(["backend", "frontend", "install-root", "install-web", "scripts", "types-e2e", "types-root", "types-web"]);
  });

  test("propagates backend failure even when script tests would succeed", async () => {
    const result = await runSuite(["unit"], { fail: "backend" });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("synthetic failure: backend");
    expect(result.records.some((record) => record.step === "scripts")).toBe(false);
    expect(result.records.some((record) => record.step === "frontend" && record.state === "end")).toBe(true);
    expect(result.output).not.toContain("Running backend tests... passed");
  });

  test("backend CI suite runs backend tests, script tests, and type checks", async () => {
    const result = await runSuite(["backend"]);
    expect(result.exitCode).toBe(0);
    expect(result.records.filter((record) => record.state === "end").map((record) => record.step).sort())
      .toEqual(["backend", "install-root", "scripts", "types-root"]);
  });

  test.each([
    ["memory is missing", {}],
    ["memory is too small", { memory: { gib: 0.5 } }],
    ["memory is not executable", { memory: { gib: 8, options: "rw,nosuid,nodev,noexec" } }],
    ["parallel workers can't start", { memory: { gib: 8 }, workersBlocked: true }],
  ])("runs backend tests in one process when %s, and says so", async (_, options) => {
    const result = await runSuite(["backend"], options);
    expect(result.exitCode).toBe(0);
    const backend = result.records.find((record) => record.step === "backend");
    expect(backend?.args.join(" ")).not.toContain("--parallel");
    expect(backend?.tmpdir).toBe(process.env.TMPDIR);
    if (process.platform === "linux") {
      expect(result.output).toContain("Backend tests will run on disk in one process");
    }
  });

  describe.skipIf(!sharedMemoryUsable())("with room in memory", () => {
    const checker = "src/testing/query-plans/check.ts";

    function memoryDirectory(result: Awaited<ReturnType<typeof runSuite>>): string {
      const directory = result.records.find((record) => record.step === "backend")?.tmpdir;
      if (!directory?.startsWith("/dev/shm/timeline-test-run-")) throw new Error(`Not in memory: ${directory}`);
      return directory;
    }

    test("runs backend tests in parallel, checks their query plans together and cleans up", async () => {
      const result = await runSuite(["backend"], { memory: { gib: 8 } });
      expect(result.exitCode).toBe(0);
      const finished = result.records.filter((record) => record.state === "end");
      expect(finished.map((record) => record.step).filter((step) => ["backend", checker, "scripts"].includes(step)))
        .toEqual(["backend", checker, "scripts"]);
      expect(finished.find((record) => record.step === "backend")?.args.some((arg) => /^--parallel=[1-8]$/.test(arg))).toBe(true);
      expect(finished.find((record) => record.step === checker)?.args.at(-1)).toEndWith("/query-plans/example.json");
      expect(finished.find((record) => record.step === "scripts")?.tmpdir).toBe(memoryDirectory(result));
      expect(existsSync(memoryDirectory(result))).toBe(false);
    });

    test.each([true, false])("checks the full query-plan inventory only in CI (CI: %s)", async (ci) => {
      const result = await runSuite(["backend"], { ci, memory: { gib: 8 } });
      expect(result.exitCode).toBe(0);
      expect(result.records.find((record) => record.step === "backend")?.args.join(" ")).toContain("--parallel=");
      expect(result.records.find((record) => record.step === checker)?.args.includes("--full-suite")).toBe(ci);
    });

    test.each(["backend", checker, "scripts"])("fails and cleans up when %s fails", async (step) => {
      const result = await runSuite(["backend"], { memory: { gib: 8 }, fail: step });
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain(`synthetic failure: ${step}`);
      // Failed tests don't hide a query-plan failure.
      expect(result.records.some((record) => record.step === checker)).toBe(true);
      expect(result.records.some((record) => record.step === "scripts")).toBe(step === "scripts");
      expect(existsSync(memoryDirectory(result))).toBe(false);
    });

    test.each([
      { signal: "SIGINT", to: "runner" },
      { signal: "SIGTERM", to: "runner" },
      { signal: "SIGINT", to: "group" },
      { signal: "SIGTERM", to: "group" },
      { signal: "SIGHUP", to: "group" },
    ] as const)("stops the tests and cleans up on $signal to the $to", async (interrupt) => {
      const result = await runSuite(["backend"], { memory: { gib: 8 }, interrupt });
      expect(result.exitCode).not.toBe(0);
      const pid = result.records.find((record) => record.step === "backend")?.pid;
      if (!pid) throw new Error("Backend tests recorded no pid");
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
      expect(existsSync(memoryDirectory(result))).toBe(false);
    });
  });

  test("checks the full query-plan inventory in CI without room in memory", async () => {
    const result = await runSuite(["backend"], { ci: true });
    expect(result.exitCode).toBe(0);
    const backend = result.records.find((record) => record.step === "backend");
    expect(backend?.args.join(" ")).not.toContain("--parallel");
    expect(backend?.fullQueryPlans).toBe("1");
  });

  test.skipIf(!sharedMemoryUsable())("stops on Ctrl+C while checking for parallel workers", async () => {
    const result = await runSuite(["backend"], {
      memory: { gib: 8 }, interrupt: { signal: "SIGINT", to: "group", during: "probe" },
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.records.map((record) => record.step)).toEqual(["install-root", "install-root", "probe"]);
  });

  test("frontend CI suite runs frontend tests and type checks without repeating the browser build", async () => {
    const result = await runSuite(["frontend"]);
    expect(result.exitCode).toBe(0);
    expect(result.records.filter((record) => record.state === "end").map((record) => record.step).sort())
      .toEqual(["frontend", "install-root", "install-web", "types-e2e", "types-web"]);
  });

  test("propagates a frontend failure and waits for the other checks", async () => {
    const result = await runSuite(["unit"], { fail: "frontend" });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("synthetic failure: frontend");
    expect(result.records.some((record) => record.step === "scripts" && record.state === "end")).toBe(true);
  });

  test("propagates script failure after backend tests pass", async () => {
    const result = await runSuite(["unit"], { fail: "scripts" });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("synthetic failure: scripts");
    expect(result.output).toContain("Running backend tests... failed");
    expect(result.records.some((record) => record.step === "backend" && record.state === "end")).toBe(true);
    expect(result.records.some((record) => record.step === "frontend" && record.state === "end")).toBe(true);
  });

  test("the full suite uses the browser build and propagates browser failure", async () => {
    const result = await runSuite([], { fail: "browser" });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("synthetic failure: browser");
    expect(result.records.some((record) => record.step === "build")).toBe(false);
    expect(result.records.some((record) => record.step === "scripts" && record.state === "end")).toBe(true);
  });

  test("forwards browser arguments without installing host dependencies", async () => {
    const result = await runSuite(["browser", "--project=chart-month"]);
    expect(result.exitCode).toBe(0);
    expect(result.records).toEqual([
      { step: "browser", state: "start", args: ["--project=chart-month"] },
      { step: "browser", state: "end", args: ["--project=chart-month"] },
    ]);
  });

  test("installs dependencies and forwards arguments for native browser checks", async () => {
    const result = await runSuite(["browser", "--project=workflows"], { ignoreSnapshots: true });
    expect(result.exitCode).toBe(0);
    expect(result.records.some((record) => record.step === "install-web")).toBe(true);
    expect(result.records.some((record) => record.step === "browser-native"
      && record.args.join(" ") === "playwright test --project=workflows")).toBe(true);
  });

  test("the full suite propagates a browser installation failure", async () => {
    const result = await runSuite([], { ignoreSnapshots: true, fail: "browser-install" });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("synthetic failure: browser-install");
    expect(result.records.some((record) => record.step === "browser-native")).toBe(false);
    expect(result.records.some((record) => record.step === "scripts" && record.state === "end")).toBe(true);
  });

  test("rejects extra arguments to non-browser suites before running checks", async () => {
    const result = await runSuite(["unit", "--project=chart-month"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("Usage:");
    expect(result.records).toEqual([]);
  });
});
