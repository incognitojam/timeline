#!/usr/bin/env python3
"""Decide what counts as native: the one definition CI, edge builds and the docs use.

App paths are what the macOS app bundle carries and a service payload cannot
replace; a change to one needs a new app. A change to package.json or bun.lock
needs one unless it only touches JavaScript packages.
Darwin coverage is wider: all of those files, whatever changed in them, plus code
that only runs or builds on a Mac. Uncertainty always counts as native.
"""

import json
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
    "bun.lockb",
    "scripts/build-service-artifact.ts", # Lays out the bundle and the payloads it runs
    ".github/workflows/macos-dmg.yml",   # Edits the app's Info.plist before signing
}
# Mostly JavaScript, which a payload replaces; app_dependencies() picks out the rest.
DEPENDENCY_FILES = ("package.json", "bun.lock")
# Shared with scripts/build-service-artifact.ts, which copies these into the app.
NATIVE_PACKAGES = "scripts/artifact/native-packages.json"
APP_PLATFORM = "darwin-arm64"
PACKAGE_NAME = r"(?:@[^/]+/)?[^/]+"
RUNTIME_FIELDS = ("dependencies", "optionalDependencies", "peerDependencies")
DEPENDENCY_FIELDS = (*RUNTIME_FIELDS, "devDependencies")
LOCK_METADATA = {*RUNTIME_FIELDS, "optionalPeers", "bin", "os", "cpu", "libc"}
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
    return (app_path(path) or path in DEPENDENCY_FILES or path in DARWIN_FILES or
            path.startswith(DARWIN_DIRECTORIES))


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


def read_json(root: Path, commit: str, path: str) -> dict:
    """A JSON object as of `commit`, allowing the trailing commas bun.lock has."""
    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise ValueError(f"repeated key in {path}")
        return dict(pairs)

    text = git(root, "show", f"{commit}:{path}").decode("utf-8")
    text = re.sub(r'("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])', lambda match: match[1] or "", text)
    value = json.loads(text, object_pairs_hook=unique)
    if not isinstance(value, dict):
        raise ValueError(f"{path} is not an object")
    return value


def package_name(key: str) -> str:
    """The package at a bun.lock key, which is a node_modules path: semver for sharp/semver."""
    return re.findall(PACKAGE_NAME, key)[-1]


def locked_key(packages: dict, key: str, need: str) -> str:
    """Where bun.lock puts the `need` of the package at `key`, or an empty string."""
    parents = re.findall(PACKAGE_NAME, key)
    paths = ("/".join([*parents[:depth], need]) for depth in range(len(parents), -1, -1))
    return next((path for path in paths if path in packages), "")


def locked_packages(packages: dict, names: list[str]) -> dict:
    """The bun.lock entries for `names` and everything they need, on any platform."""
    found = {}
    queue = list(names)
    while queue:
        key = queue.pop()
        if key in found:
            continue
        entry = packages[key]
        # A registry package: name@version, registry, metadata, integrity.
        if ([type(part) for part in entry] != [str, str, dict, str] or not entry[2].keys() <= LOCK_METADATA or
                not re.fullmatch(rf"{re.escape(package_name(key))}@\d\S*", entry[0]) or
                not re.fullmatch(r"sha\d+-\S+", entry[3])):
            raise ValueError(f"unfamiliar bun.lock entry for {key}")
        found[key] = entry
        metadata = entry[2]
        for need in {need for field in RUNTIME_FIELDS for need in metadata.get(field, {}).keys()}:
            path = locked_key(packages, key, need)
            if path:
                queue.append(path)
            elif need not in metadata.get("optionalPeers", []):
                raise ValueError(f"bun.lock has no {need}, which {key} needs")
    return found


def app_dependencies(root: Path, commit: str) -> dict:
    """What package.json and bun.lock put in the app that a payload cannot replace.
    Raises when it cannot tell."""
    manifest, lock = (read_json(root, commit, path) for path in DEPENDENCY_FILES)
    if json.dumps(lock["lockfileVersion"]) != "1":
        raise ValueError("unfamiliar bun.lock version")
    packages, workspace = lock["packages"], lock["workspaces"][""]
    if any(manifest.get(field) != workspace.get(field) for field in DEPENDENCY_FIELDS):
        raise ValueError("bun.lock does not match package.json")
    copied = read_json(root, commit, NATIVE_PACKAGES)["copied"]
    # Trusted packages run install scripts, which can change what the build copies.
    trusted = {*manifest.get("trustedDependencies", []), *lock.get("trustedDependencies", [])}
    native = locked_packages(packages, [
        *(name.replace("{platform}", APP_PLATFORM) for name in copied),
        *(key for key in packages if package_name(key) in trusted)])
    # A package for one platform holds native code, so the service may need one that
    # the build does not copy yet.
    service = locked_packages(packages, [name for field in RUNTIME_FIELDS for name in workspace.get(field, {})])
    native.update({key: entry for key, entry in service.items() if entry[2].keys() & {"os", "cpu"}})

    def settings(source: dict) -> dict:
        # Everything except the ranges of JavaScript packages.
        kept = {key: value for key, value in source.items() if key not in DEPENDENCY_FIELDS}
        kept["native ranges"] = {f"{field}/{name}": spec for field in DEPENDENCY_FIELDS
                                 for name, spec in source.get(field, {}).items() if name in native}
        return kept

    return {
        "package.json": settings(manifest),
        "bun.lock": {key: value for key, value in lock.items() if key not in ("workspaces", "packages")},
        "bun.lock workspaces": {name: settings(workspace) for name, workspace in lock["workspaces"].items()},
        "native or trusted packages": native,
    }


def app_change(root: Path, parent: str, commit: str) -> str:
    """Why a payload built from `commit` needs a newer app than one built from its
    first parent, or an empty string if it does not."""
    paths = changed_paths(root, *([parent] if parent else ["--root"]), commit)
    changed = [path for path in paths if app_path(path)]
    if changed:
        return f"{changed[0]} changed"
    if not any(path in DEPENDENCY_FILES for path in paths):
        return ""
    try:
        if not parent:
            raise ValueError("no parent to compare with")
        before, after = app_dependencies(root, parent), app_dependencies(root, commit)
    # A git timeout is not an answer, so it still fails the run.
    except (subprocess.CalledProcessError, ValueError, LookupError, TypeError, AttributeError) as error:
        return f"could not compare dependencies ({type(error).__name__}: {error})"
    # As JSON, because Python calls 1 and true equal.
    different = [part for part in after
                 if json.dumps(before[part], sort_keys=True) != json.dumps(after[part], sort_keys=True)]
    return f"{', '.join(different)} changed" if different else ""


def app_commit(commit: str, root: Path) -> str:
    """The newest commit up to `commit`, along its first parents, that needs a new
    app. A service payload built from `commit` needs an app built from it or later."""
    if not re.fullmatch(r"[0-9a-fA-F]{40}", commit):
        raise ValueError("expected a full commit SHA")
    for line in git(root, "rev-list", "--first-parent", "--parents", commit).decode("ascii").splitlines():
        sha, *parents = line.split()
        reason = app_change(root, parents[0] if parents else "", sha)
        if reason:
            print(f"native_check: {sha} needs a new app: {reason}", file=sys.stderr)
            return sha
    raise ValueError(f"no commit up to {commit} needs an app")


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
