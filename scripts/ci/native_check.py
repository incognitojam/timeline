#!/usr/bin/env python3
"""Decide what counts as native: the one definition CI, edge builds and the docs use.

App paths are what the macOS app bundle carries and a service payload cannot
replace; a change to one needs a new app. Darwin coverage is wider: those plus
code that only runs or builds on a Mac. Uncertainty always counts as native.
"""

import os
from pathlib import Path
import re
import subprocess
import sys


# Most src/ and web/ changes use Linux and ship in a service payload; the
# paths below are narrow exceptions. Keep the exact policy beside the detector.
APP_DIRECTORIES = (
    "tools/timeline-app/",       # Swift, plists, Sparkle, signing and DMG assets
    "tools/timeline-gmessages/", # Darwin sidecar and its Go dependencies
    "deploy/macos/",            # Files copied into the app and launchd helpers
    "scripts/artifact/",        # Packaged launchers and environment handling
)
APP_FILES = {
    "mise.toml",                # Go pin for the sidecar
    "bunfig.toml",              # Installation policy also affects native packages
    "package.json",             # Bun pin and native runtime dependencies
    "bun.lock",                 # Includes Darwin Sharp/libvips/sqlite-vec packages
    "bun.lockb",
    "scripts/build-service-artifact.ts", # Lays out the bundle and the payloads it runs
    ".github/workflows/macos-dmg.yml",   # Edits the app's Info.plist before signing
}
# Darwin coverage beyond the app paths: these ship in a payload or not at all.
DARWIN_DIRECTORIES = (
    "tools/timeline-recall/",    # Capture tools and the local signing identity
    "scripts/sqlite/",          # Native macOS library builder and verification
    "scripts/ci/",              # Changes to this decision must run on Mac
    ".github/workflows/",
    ".github/actions/",
)
DARWIN_FILES = {
    "web/package.json",         # Darwin esbuild/Rollup/Tailwind binaries
    "web/bun.lock",
    "web/bun.lockb",
    "web/bunfig.toml",
    "src/db/sqlite-pin.ts",
    "src/db/sqlite-runtime.ts",
    "src/lib/background-priority.ts", # Darwin FFI runs during worker startup
    "src/media/cache-size.ts",
    "src/platforms/call-recordings/parser.ts",
    "src/platforms/call-recordings/transcribe/audio.ts",
    "src/sync/network-guard.ts",
    "src/sync/power-guard.ts",
    "scripts/smoke-service-artifact.sh",
    "scripts/smoke-service.sh",
    "scripts/print-build-number.sh",
    "scripts/print-product-version.ts",
    "scripts/sync-product-version.ts",
    "scripts/check-product-version.ts",
    "scripts/toolchain.sh",
}


def app_path(path: str) -> bool:
    return path in APP_FILES or path.startswith(APP_DIRECTORIES)


def native_path(path: str) -> bool:
    return app_path(path) or path in DARWIN_FILES or path.startswith(DARWIN_DIRECTORIES)


def git(root: Path, *args: str) -> bytes:
    return subprocess.run(
        ["git", *args], cwd=root, check=True, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, timeout=30,
    ).stdout


def changed_paths(root: Path, *revisions: str) -> list[str]:
    # Disable rename detection so moving OUT of a native directory still
    # includes the deleted native path. NUL delimiters preserve odd filenames.
    changed = git(root, "diff-tree", "-r", "--name-only", "--no-commit-id", "--no-renames", "-z", *revisions, "--")
    if changed and not changed.endswith(b"\0"):
        raise ValueError("incomplete changed-path output")
    return [path for path in changed.decode("utf-8").split("\0") if path]


def app_commit(commit: str, root: Path) -> str:
    """The newest commit up to `commit`, along its first parents, that changed an
    app path. A service payload built from `commit` needs an app built from it or later."""
    if not re.fullmatch(r"[0-9a-fA-F]{40}", commit):
        raise ValueError("expected a full commit SHA")
    for line in git(root, "rev-list", "--first-parent", "--parents", commit).decode("ascii").splitlines():
        sha, *parents = line.split()
        if any(app_path(path) for path in changed_paths(root, *([parents[0]] if parents else ["--root"]), sha)):
            return sha
    raise ValueError(f"no commit up to {commit} changed an app path")


def detect(base: str, head: str, root: Path) -> tuple[bool, str]:
    try:
        if not all(re.fullmatch(r"[0-9a-fA-F]{40}", sha) for sha in (base, head)):
            raise ValueError("expected full base and head commit SHAs")
        bases = git(root, "merge-base", "--all", base, head).splitlines()
        if len(bases) != 1:
            raise ValueError("no unambiguous merge base")
        paths = changed_paths(root, bases[0].decode("ascii"), head)
        matches = [path for path in paths if native_path(path)]
        if matches:
            return True, f"{len(matches)} native path(s) changed"
        return False, "complete diff contains no native paths"
    except (OSError, subprocess.SubprocessError, ValueError, UnicodeError) as error:
        return True, f"could not determine changed paths ({type(error).__name__})"


def main() -> None:
    if len(sys.argv) == 3 and sys.argv[1] == "app-commit":
        try:
            print(app_commit(sys.argv[2], Path.cwd()))
        except (OSError, subprocess.SubprocessError, ValueError, UnicodeError) as error:
            sys.exit(f"native_check: {error}")
        return
    if len(sys.argv) == 3:
        required, reason = detect(sys.argv[1], sys.argv[2], Path.cwd())
    else:
        required, reason = True, "expected base and head arguments"
    decision = f"required={str(required).lower()}"
    print(f"Native check: {decision}; {reason}")
    if "GITHUB_OUTPUT" in os.environ:
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            output.write(decision + "\n")


if __name__ == "__main__":
    main()
