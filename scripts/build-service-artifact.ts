#!/usr/bin/env bun

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";
import { PRODUCT_VERSION } from "../src/product-version";
// Shared with scripts/ci/native_check.py, which decides when a payload needs a newer app.
import nativePackages from "./artifact/native-packages.json";

const repoRoot = resolve(import.meta.dir, "..");
const ARTIFACT_MARKER = ".timeline-service-artifact";
const ARTIFACT_DIRECTORY_NAME = "timeline-service";
const PAYLOAD_DIRECTORY_NAME = "timeline-service-payload";

const USAGE =
  "usage: bun run build:service [--payload --requires-app-build <build>] [--output <directory>]";

// A payload is the service's JavaScript and web app without the native parts,
// which stay in the app bundle; TimelineAgent runs it from service-payloads/.
interface PayloadOptions {
  requiresAppBuild: number;
}

function parseArgs(args: string[]): { outputPath: string; payload: PayloadOptions | null } {
  let output: string | undefined;
  let payload = false;
  let requiresAppBuild: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--payload") payload = true;
    else if (arg === "--output" && args[i + 1]) output = args[++i];
    else if (arg === "--requires-app-build" && args[i + 1]) requiresAppBuild = args[++i];
    else throw new Error(USAGE);
  }
  if (payload !== (requiresAppBuild !== undefined)) throw new Error(USAGE);
  if (requiresAppBuild !== undefined && !/^\d+$/.test(requiresAppBuild)) {
    throw new Error(`--requires-app-build must be a build number: ${requiresAppBuild}`);
  }
  const name = payload ? PAYLOAD_DIRECTORY_NAME : ARTIFACT_DIRECTORY_NAME;
  return {
    outputPath: output ? resolve(output) : join(repoRoot, "dist", name),
    payload: requiresAppBuild === undefined ? null : { requiresAppBuild: Number(requiresAppBuild) },
  };
}

function assertSafeOutputPath(outputPath: string, directoryName: string): void {
  if (
    outputPath === parse(outputPath).root ||
    outputPath === repoRoot ||
    outputPath === dirname(repoRoot)
  ) {
    throw new Error(`refusing unsafe artifact output path: ${outputPath}`);
  }
  if (basename(outputPath) !== directoryName) {
    throw new Error(`artifact output directory must be named ${directoryName}: ${outputPath}`);
  }
  if (existsSync(outputPath) && !existsSync(join(outputPath, ARTIFACT_MARKER))) {
    throw new Error(`refusing to replace a directory without ${ARTIFACT_MARKER}: ${outputPath}`);
  }
}

async function run(command: string[], cwd = repoRoot): Promise<void> {
  const child = Bun.spawn(command, {
    cwd,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed with exit code ${exitCode}`);
  }
}

function gitOutput(args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  }
  return result.stdout.toString().trim();
}

function git(...args: string[]): string {
  const value = gitOutput(args);
  if (!value) throw new Error(`git ${args.join(" ")} returned no value`);
  return value;
}

function appBuildNumber(): string {
  const result = Bun.spawnSync([join(repoRoot, "scripts", "print-build-number.sh")], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`could not determine Timeline build number: ${result.stderr.toString().trim()}`);
  }
  const value = result.stdout.toString().trim();
  if (!value) throw new Error("build-number script returned no value");
  return value;
}

function copyRuntimePackage(packageName: string, modulesRoot: string): void {
  const source = join(repoRoot, "node_modules", ...packageName.split("/"));
  if (!existsSync(source)) {
    throw new Error(`required runtime package is missing: ${packageName}`);
  }
  const destination = join(modulesRoot, ...packageName.split("/"));
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination, { recursive: true, filter: (path) => basename(path) !== ".bin" });
}

async function buildArtifact(outputPath: string, payload: PayloadOptions | null): Promise<void> {
  if (!["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch)) {
    throw new Error(`service artifacts support macOS and glibc Linux arm64/x64, not ${process.platform}-${process.arch}`);
  }

  if (process.platform === "linux") {
    const libc = Bun.spawnSync(["getconf", "GNU_LIBC_VERSION"], { stdout: "pipe", stderr: "pipe" });
    if (libc.exitCode !== 0 || !libc.stdout.toString().startsWith("glibc ")) {
      throw new Error("Linux service artifacts require glibc (musl is not supported)");
    }
  }

  const packageJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8")) as {
    packageManager?: unknown;
  };
  const expectedBunVersion =
    typeof packageJson.packageManager === "string"
      ? /^bun@([^+]+)/.exec(packageJson.packageManager)?.[1]
      : undefined;
  if (!expectedBunVersion) {
    throw new Error("package.json has no pinned Bun packageManager version");
  }
  if (Bun.version !== expectedBunVersion) {
    throw new Error(`artifact requires Bun ${expectedBunVersion}, running ${Bun.version}`);
  }
  const version = PRODUCT_VERSION;
  const buildNumber = process.env.TIMELINE_BUILD_NUMBER ?? appBuildNumber();
  if (!/^\d+$/.test(buildNumber)) {
    throw new Error(`Timeline build number must contain only digits: ${buildNumber}`);
  }
  if (payload && payload.requiresAppBuild > Number(buildNumber)) {
    throw new Error(
      `a payload must require an app build no newer than its own build ${buildNumber}: ${payload.requiresAppBuild}`,
    );
  }

  await run([process.execPath, "run", "build"], join(repoRoot, "web"));

  const outputParent = dirname(outputPath);
  mkdirSync(outputParent, { recursive: true });
  const stage = mkdtempSync(join(outputParent, `.${basename(outputPath)}-build.`));
  try {
    const resourcesDir = payload ? stage : join(stage, "Resources");
    const runtimeDir = join(resourcesDir, "runtime");
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(stage, ARTIFACT_MARKER), "Timeline relocatable service artifact\n");

    const build = await Bun.build({
      entrypoints: [
        join(repoRoot, "src", "service.ts"),
        join(repoRoot, "src", "scheduler", "worker.ts"),
        join(repoRoot, "src", "workspaces", "t3-stdio.ts"),
        join(repoRoot, "src", "db", "pool-worker.ts"),
        join(repoRoot, "src", "platforms", "bank", "pdf-worker.ts"),
        // Artifact probes use the same SQLite entry point as the service.
        join(repoRoot, "src", "db", "sqlite.ts"),
        join(repoRoot, "src", "platforms", "monzo", "parser.ts"),
        join(repoRoot, "src", "platforms", "claude", "parser.ts"),
      ],
      root: join(repoRoot, "src"),
      outdir: runtimeDir,
      target: "bun",
      external: nativePackages.external,
      minify: false,
      sourcemap: "none",
      // Bun.build otherwise inlines the build machine's NODE_ENV, defaulting
      // to "development", which would disable the service's auth requirement.
      define: { "process.env.NODE_ENV": "process.env.NODE_ENV" },
    });
    if (!build.success) {
      for (const log of build.logs) console.error(log);
      throw new Error("service bundle failed");
    }

    if (!payload) {
      const modulesRoot = join(runtimeDir, "node_modules");
      const platform = `${process.platform}-${process.arch}`;
      for (const packageName of nativePackages.copied) {
        copyRuntimePackage(packageName.replace("{platform}", platform), modulesRoot);
      }

      const binDir = join(stage, "bin");
      mkdirSync(binDir, { recursive: true });
      const bunExecutable = realpathSync(process.execPath);
      cpSync(bunExecutable, join(binDir, "bun"));
      chmodSync(join(binDir, "bun"), 0o755);
      cpSync(
        join(repoRoot, "scripts", "artifact", "timeline-environment"),
        join(binDir, "timeline-environment"),
      );
      cpSync(join(repoRoot, "scripts", "artifact", "timeline-service"), join(binDir, "timeline-service"));
      chmodSync(join(binDir, "timeline-service"), 0o755);

      await run(["bash", join(repoRoot, "tools", "timeline-gmessages", "build-bundled.sh"), stage]);
    }

    cpSync(join(repoRoot, "web", "dist"), join(resourcesDir, "web"), { recursive: true });

    const builtAt = process.env.TIMELINE_BUILT_AT ?? new Date().toISOString();
    if (Number.isNaN(Date.parse(builtAt))) {
      throw new Error(`build time must be an ISO-compatible timestamp: ${builtAt}`);
    }
    const versionInfo = {
      version,
      build: buildNumber,
      commit: git("rev-parse", "--short=7", "HEAD"),
      commitFull: git("rev-parse", "HEAD"),
      message: git("log", "-1", "--format=%s"),
      branch: process.env.GITHUB_REF_NAME ?? git("rev-parse", "--abbrev-ref", "HEAD"),
      builtAt,
      dirty: gitOutput(["status", "--porcelain"]) !== "",
    };
    writeFileSync(join(resourcesDir, "version.json"), `${JSON.stringify(versionInfo, null, 2)}\n`);
    if (payload) {
      const payloadInfo = { build: Number(buildNumber), requiresAppBuild: payload.requiresAppBuild };
      writeFileSync(join(stage, "payload.json"), `${JSON.stringify(payloadInfo, null, 2)}\n`);
    }

    rmSync(outputPath, { recursive: true, force: true });
    renameSync(stage, outputPath);
    console.log(`Built ${payload ? "service payload" : "relocatable service artifact"}: ${outputPath}`);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

const { outputPath, payload } = parseArgs(process.argv.slice(2));
assertSafeOutputPath(outputPath, payload ? PAYLOAD_DIRECTORY_NAME : ARTIFACT_DIRECTORY_NAME);
await buildArtifact(outputPath, payload);
