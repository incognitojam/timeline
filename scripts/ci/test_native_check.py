import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from native_check import (
    NATIVE_PACKAGES, PACKAGE_NAME, RUNTIME_FIELDS, app_change, app_commit, app_path, detect, locked_key,
    native_path, read_json,
)
from trusted_ci import main as plan_coverage, native_required


ROOT = Path(__file__).resolve().parents[2]


class NativeCheckTests(unittest.TestCase):
    def setUp(self):
        scratch = ROOT / ".scratch"
        subprocess.run(["git", "check-ignore", "-q", ".scratch/"], cwd=ROOT, check=True)
        scratch.mkdir(exist_ok=True)
        self.directory = tempfile.TemporaryDirectory(prefix="native-check-test-", dir=scratch)
        self.addCleanup(self.directory.cleanup)
        self.repo = Path(self.directory.name)
        self.git("init", "--quiet", "--initial-branch=main")
        self.git("config", "user.name", "Test Author")
        self.git("config", "user.email", "author@example.com")
        self.write("src/example.ts", "// portable\n")
        self.write("tools/timeline-app/Example.swift", "// native\n")
        self.base = self.commit()

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, stderr=subprocess.PIPE).decode().strip()

    def write(self, path, text):
        destination = self.repo / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(text)

    def commit(self):
        self.git("add", "--all")
        self.git("-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
                 "commit", "--quiet", "-m", "test: synthetic change")
        return self.git("rev-parse", "HEAD")

    def test_portable_only_changes_skip(self):
        self.write("src/example.ts", "// changed portable code\n")
        self.write("web/src/example.ts", "// web\n")
        self.write(".changeset/synthetic.md", "---\n---\n")
        self.assertFalse(detect(self.base, self.commit(), self.repo)[0])

    @patch("trusted_ci.api")
    def test_main_compares_to_the_latest_green_first_parent(self, api):
        self.write("web/bun.lock", "{}\n")
        native = self.commit()
        self.write("src/example.ts", "// portable follow-up\n")
        head = self.commit()
        api.return_value = {"workflow_runs": [{"head_sha": self.base}]}
        self.assertTrue(native_required(head, self.repo)[0])
        api.return_value["workflow_runs"].append({"head_sha": native})
        self.assertFalse(native_required(head, self.repo)[0])

    @patch("trusted_ci.api")
    def test_main_never_uses_itself_or_a_newer_run_as_baseline(self, api):
        self.write("src/example.ts", "// first change\n")
        head = self.commit()
        self.write("src/example.ts", "// later\n")
        newer = self.commit()
        api.return_value = {"workflow_runs": [{"head_sha": newer}, {"head_sha": head}]}
        self.assertTrue(native_required(head, self.repo)[0])

    @patch("trusted_ci.api")
    def test_failed_nightly_or_unavailable_history_never_permits_a_skip(self, api):
        output = self.repo / "outputs"
        with patch.dict(os.environ, GITHUB_OUTPUT=str(output), GITHUB_SHA=self.base):
            api.return_value = {"workflow_runs": [{"conclusion": "failure"}]}
            plan_coverage()
            api.assert_called_once()
            api.side_effect = OSError()
            plan_coverage()
        self.assertFalse(output.exists())

    def test_darwin_only_source_change_runs(self):
        self.write("src/lib/background-priority.ts", "// Darwin FFI change\n")
        self.assertTrue(detect(self.base, self.commit(), self.repo)[0])

    def test_native_addition_and_odd_filename_run(self):
        self.write("tools/timeline-app/space and\nnewline.swift", "// native\n")
        self.assertTrue(detect(self.base, self.commit(), self.repo)[0])

    def test_native_deletion_runs(self):
        (self.repo / "tools/timeline-app/Example.swift").unlink()
        self.assertTrue(detect(self.base, self.commit(), self.repo)[0])

    def test_rename_out_of_native_directory_runs(self):
        self.git("mv", "tools/timeline-app/Example.swift", "src/moved.swift")
        self.assertTrue(detect(self.base, self.commit(), self.repo)[0])

    def test_rename_into_native_directory_runs(self):
        self.git("mv", "src/example.ts", "tools/timeline-app/moved.ts")
        self.assertTrue(detect(self.base, self.commit(), self.repo)[0])

    def test_full_pr_diff_keeps_earlier_native_change(self):
        self.write("tools/timeline-app/Example.swift", "// changed native\n")
        self.commit()
        self.write("src/example.ts", "// later portable change\n")
        self.assertTrue(detect(self.base, self.commit(), self.repo)[0])

    def test_base_branch_changes_do_not_count_as_pr_changes(self):
        self.git("switch", "--quiet", "-c", "feature")
        self.write("src/example.ts", "// branch portable change\n")
        head = self.commit()
        self.git("switch", "--quiet", "main")
        self.write("tools/timeline-app/Example.swift", "// main native change\n")
        self.assertFalse(detect(self.commit(), head, self.repo)[0])

    def test_unknown_commit_runs(self):
        required, reason = detect(self.base, "0" * 40, self.repo)
        self.assertTrue(required)
        self.assertIn("could not determine", reason)

    def test_malformed_sha_runs(self):
        self.assertTrue(detect("--not-a-sha", self.base, self.repo)[0])

    def test_git_error_and_partial_output_run(self):
        with patch("native_check.git", side_effect=FileNotFoundError):
            self.assertTrue(detect(self.base, self.base, self.repo)[0])
        with patch("native_check.git", side_effect=[self.base.encode(), b"src/example.ts"]):
            self.assertTrue(detect(self.base, self.base, self.repo)[0])
        with patch("native_check.git", return_value=b"a\nb\n"):
            self.assertTrue(detect(self.base, self.base, self.repo)[0])

    def test_failure_emits_true_for_actions(self):
        output = self.repo / "actions-output"
        result = subprocess.run(
            ["python3", str(ROOT / "scripts/ci/native_check.py"), self.base, "0" * 40],
            cwd=self.repo, env={**os.environ, "GITHUB_OUTPUT": str(output)},
            capture_output=True, text=True, check=True,
        )
        self.assertEqual(output.read_text(), "required=true\n")
        self.assertIn("could not determine", result.stdout)

    def test_native_dependency_and_coverage_paths(self):
        for path in ["mise.toml", "bunfig.toml", "package.json", "bun.lock",
                     "web/package.json", "web/bun.lock", "web/bunfig.toml",
                     "src/lib/background-priority.ts", "src/media/cache-size.ts",
                     "src/db/sqlite-pin.ts", "src/db/sqlite-runtime.ts",
                     "src/sync/network-guard.ts", "src/sync/power-guard.ts",
                     "src/platforms/call-recordings/parser.ts",
                     "src/platforms/call-recordings/transcribe/audio.ts",
                     "scripts/print-build-number.sh",
                     "scripts/build-service-artifact.ts", "scripts/artifact/timeline-service",
                     "scripts/sqlite/build.ts", "scripts/smoke-service.sh",
                     "tools/timeline-app/sparkle.sh", "tools/timeline-app/package-dmg.sh",
                     "tools/timeline-recall/create-signing-identity.sh",
                     "tools/timeline-gmessages/go.sum", "deploy/macos/run-tailscale.sh",
                     ".github/workflows/ci.yml", ".github/actions/setup/action.yml",
                     "scripts/ci/native_check.py"]:
            with self.subTest(path=path):
                self.assertTrue(native_path(path))
        for path in ["src/service.ts", "web/src/app.tsx", "docs/operations/development.md",
                     "tools/timeline-app-other/file", "AGENTS.md",
                     "tools/timeline-android/app/build.gradle.kts"]:
            with self.subTest(path=path):
                self.assertFalse(native_path(path))

    def test_app_paths_are_the_native_parts_a_payload_cannot_replace(self):
        for path in ["tools/timeline-app/Info.plist", "tools/timeline-gmessages/go.sum",
                     "deploy/macos/run-tailscale.sh", "scripts/artifact/timeline-service",
                     "mise.toml", "bunfig.toml", "scripts/build-service-artifact.ts", NATIVE_PACKAGES,
                     ".github/workflows/macos-dmg.yml"]:
            with self.subTest(path=path):
                self.assertTrue(app_path(path))
        for path in ["src/lib/background-priority.ts", "web/bun.lock", "scripts/ci/native_check.py",
                     ".github/workflows/edge.yml", "tools/timeline-recall/main.swift", "src/service.ts"]:
            with self.subTest(path=path):
                self.assertFalse(app_path(path))
                self.assertTrue(native_path(path) or path == "src/service.ts")

    # app_change: these start from the repository's own dependency files, plus made-up
    # packages, so that updating a real one does not break a test.
    def commit_dependencies(self):
        for path in ("package.json", "bun.lock", NATIVE_PACKAGES):
            self.write(path, (ROOT / path).read_text())
        before = self.commit()
        manifest, lock = (read_json(self.repo, before, path) for path in ("package.json", "bun.lock"))
        for source in (manifest, lock["workspaces"][""]):
            source["dependencies"]["example-js"] = "^1.0.0"
        packages = lock["packages"]
        packages["example-js"] = ["example-js@1.0.0", "", {}, "sha512-js"]
        packages["example-need"] = ["example-need@1.0.0", "", {"dependencies": {"example-deep": "1.0.0"}}, "sha512-need"]
        packages["example-deep"] = ["example-deep@1.0.0", "", {}, "sha512-deep"]
        packages["example-peer"] = ["example-peer@1.0.0", "", {}, "sha512-peer"]
        sharp = packages["sharp"][2]
        sharp["dependencies"]["example-need"] = "1.0.0"
        for peer in ("example-peer", "example-absent"):
            sharp.setdefault("peerDependencies", {})[peer] = "*"
            sharp.setdefault("optionalPeers", []).append(peer)
        self.write("package.json", json.dumps(manifest))
        self.write("bun.lock", json.dumps(lock))
        return self.commit()

    def change_range(self, field, name, spec):
        """Why the app changes when package.json and bun.lock both change a range."""
        before = self.git("rev-parse", "HEAD")
        manifest, lock = (read_json(self.repo, before, path) for path in ("package.json", "bun.lock"))
        for source in (manifest, lock["workspaces"][""]):
            source.setdefault(field, {})[name] = spec
        self.write("package.json", json.dumps(manifest))
        self.write("bun.lock", json.dumps(lock))
        return app_change(self.repo, before, self.commit())

    def change(self, path, edit):
        """Why the app changes when `edit` changes the parsed file at `path`."""
        before = self.git("rev-parse", "HEAD")
        value = read_json(self.repo, before, path)
        edit(value)
        self.write(path, json.dumps(value))
        return app_change(self.repo, before, self.commit())

    def test_javascript_dependency_updates_do_not_change_the_app(self):
        before = self.commit_dependencies()
        manifest, lock = (read_json(self.repo, before, path) for path in ("package.json", "bun.lock"))
        for source in (manifest, lock["workspaces"][""]):
            source["dependencies"]["example-js"] = "^2.0.0"
            source["dependencies"]["example-new"] = "^1.0.0"
            source["devDependencies"]["example-tool"] = "^1.0.0"
        lock["packages"]["example-js"] = ["example-js@2.0.0", "", {}, "sha512-js-2"]
        lock["packages"]["example-new"] = ["example-new@1.0.0", "", {}, "sha512-new"]
        # A developer tool's native parts never reach the service.
        lock["packages"]["example-tool"] = ["example-tool@1.0.0", "", {"os": "darwin", "cpu": "arm64"}, "sha512-tool"]
        self.write("package.json", json.dumps(manifest))
        self.write("bun.lock", json.dumps(lock))
        head = self.commit()
        self.assertEqual(app_change(self.repo, before, head), "")
        self.assertEqual(app_commit(head, self.repo), before)
        # The Mac job still runs for it.
        self.assertTrue(detect(before, head, self.repo)[0])

    def test_a_javascript_range_does_not_change_the_app_however_it_is_declared(self):
        self.commit_dependencies()
        for field in (*RUNTIME_FIELDS, "devDependencies"):
            with self.subTest(field=field):
                self.assertEqual("", self.change_range(field, "example-js", f"^1.0.{len(field)}"))

    def test_every_copied_package_and_what_it_needs_changes_the_app(self):
        self.commit_dependencies()
        copied = json.loads((ROOT / NATIVE_PACKAGES).read_text())["copied"]
        for name in [*(name.replace("{platform}", "darwin-arm64") for name in copied),
                     "example-need", "example-deep", "example-peer"]:
            with self.subTest(name=name):
                self.assertIn("native or trusted packages", self.change(
                    "bun.lock", lambda lock, name=name: lock["packages"][name].__setitem__(3, "sha512-changed")))

    def test_a_nested_copy_of_a_native_dependency_changes_the_app(self):
        self.commit_dependencies()
        self.assertIn("native or trusted packages", self.change("bun.lock", lambda lock: lock["packages"].update(
            {"sharp/semver": ["semver@6.0.0", "", {}, "sha512-nested"]})))

    def test_a_native_package_the_build_does_not_copy_changes_the_app(self):
        self.commit_dependencies()
        def add(lock):
            lock["packages"]["example-js"][2]["optionalDependencies"] = {"example-darwin": "1.0.0"}
            lock["packages"]["example-darwin"] = ["example-darwin@1.0.0", "", {"os": "darwin"}, "sha512-darwin"]
        self.assertIn("native or trusted packages", self.change("bun.lock", add))

    def test_a_native_package_of_the_service_changes_the_app_however_it_is_declared(self):
        for field in RUNTIME_FIELDS:
            with self.subTest(field=field):
                self.commit_dependencies()
                self.change("bun.lock", lambda lock: lock["packages"].update(
                    {"example-darwin": ["example-darwin@1.0.0", "", {"os": "darwin"}, "sha512-darwin"]}))
                self.change_range(field, "example-darwin", "^1.0.0")
                self.assertEqual("native or trusted packages changed", self.change(
                    "bun.lock", lambda lock: lock["packages"]["example-darwin"].__setitem__(3, "sha512-changed")))

    def test_every_copy_of_a_trusted_package_changes_the_app(self):
        self.commit_dependencies()
        self.change("bun.lock", lambda lock: lock["packages"].update(
            {"example-js/example-trusted": ["example-trusted@1.0.0", "", {}, "sha512-trusted"]}))
        self.change("package.json", lambda source: source.update({"trustedDependencies": ["example-js", "example-trusted"]}))
        for key in ("example-js", "example-js/example-trusted"):
            with self.subTest(key=key):
                self.assertEqual("native or trusted packages changed", self.change(
                    "bun.lock", lambda lock, key=key: lock["packages"][key].__setitem__(3, "sha512-changed")))

    def test_bun_and_install_settings_change_the_app(self):
        self.commit_dependencies()
        for path, settings in {
            "package.json": {"packageManager": "bun@99.0.0", "version": "99.0.0", "trustedDependencies": ["example-js"],
                             "overrides": {"example": "1.0.0"}, "scripts": {"postinstall": "true"}, "unfamiliar": 1},
            "bun.lock": {"configVersion": True, "trustedDependencies": ["example-js"], "overrides": {"example": "1.0.0"},
                         "patchedDependencies": {"example@1.0.0": "example.patch"}, "unfamiliar": 1},
        }.items():
            for key, value in settings.items():
                with self.subTest(path=path, key=key):
                    reason = self.change(path, lambda source, key=key, value=value: source.update({key: value}))
                    self.assertIn(path, reason)

    def test_a_native_package_range_changes_the_app(self):
        self.commit_dependencies()
        self.assertEqual("package.json, bun.lock workspaces changed", self.change_range("dependencies", "sharp", "*"))

    def test_a_lock_that_does_not_match_package_json_changes_the_app(self):
        self.commit_dependencies()
        self.assertIn("could not compare", self.change(
            "package.json", lambda source: source["dependencies"].update({"example-js": "*"})))
        self.commit_dependencies()
        self.assertIn("could not compare", self.change_range("dependencies", "example-unlocked", "*"))

    def test_dependency_files_it_cannot_read_change_the_app(self):
        for path, text in [("package.json", "{"), ("package.json", "[]"), ("bun.lock", ""), ("bun.lock", "[]"),
                           ("bun.lock", '{"lockfileVersion": 1, "lockfileVersion": 1}'),
                           ("bun.lock", '{"lockfileVersion": 1}')]:
            with self.subTest(path=path, text=text):
                before = self.commit_dependencies()
                self.write(path, text)
                self.assertIn("could not compare", app_change(self.repo, before, self.commit()))
        for path in ("package.json", "bun.lock"):
            with self.subTest(deleted=path):
                before = self.commit_dependencies()
                (self.repo / path).unlink()
                self.assertIn("could not compare", app_change(self.repo, before, self.commit()))

    def test_an_unfamiliar_lock_changes_the_app(self):
        def missing(lock): del lock["packages"]["example-deep"]
        def only_nested_elsewhere(lock):
            lock["packages"]["example-js/example-deep"] = lock["packages"].pop("example-deep")
        def native_shape(lock): lock["packages"]["sharp"] = ["sharp@file:sharp.tgz", {}]
        def javascript_shape(lock): lock["packages"]["example-js"] = ["example-js@file:example.tgz", {}]
        def empty(lock): lock["packages"]["example-js"] = ["", "", {}, ""]
        def another_package(lock): lock["packages"]["example-js"][0] = "example-other@1.0.0"
        def no_version(lock): lock["packages"]["example-js"][0] = "example-js@"
        def no_digest(lock): lock["packages"]["example-js"][3] = "sha"
        def empty_key(lock): lock["packages"][""] = lock["packages"]["example-js"]
        def dependency_list(lock): lock["packages"]["example-js"][2]["dependencies"] = []
        def metadata(lock): lock["packages"]["sharp"][2]["unfamiliar"] = {}
        def version(lock): lock["lockfileVersion"] = 99
        def malformed_version(lock): lock["lockfileVersion"] = True
        for edit in (missing, only_nested_elsewhere, native_shape, javascript_shape, empty, another_package,
                     no_version, no_digest, empty_key, dependency_list, metadata, version, malformed_version):
            with self.subTest(edit=edit.__name__):
                self.commit_dependencies()
                self.assertIn("could not compare", self.change("bun.lock", edit))

    def test_dependency_changes_without_the_package_list_change_the_app(self):
        self.commit_dependencies()
        (self.repo / NATIVE_PACKAGES).unlink()
        self.commit()
        self.assertIn("could not compare", self.change_range("dependencies", "example-js", "*"))

    def test_a_git_timeout_is_not_an_answer(self):
        before = self.commit_dependencies()
        self.write("package.json", (ROOT / "package.json").read_text())
        head = self.commit()
        with patch("native_check.read_json", side_effect=subprocess.TimeoutExpired("git", 30)):
            with self.assertRaises(subprocess.TimeoutExpired):
                app_change(self.repo, before, head)

    def test_the_builder_copies_everything_its_external_packages_need(self):
        self.write("bun.lock", (ROOT / "bun.lock").read_text())
        packages = read_json(self.repo, self.commit(), "bun.lock")["packages"]
        listed = json.loads((ROOT / NATIVE_PACKAGES).read_text())
        for platform in ("darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"):
            system, cpu = platform.split("-")
            needed, queue = set(), list(listed["external"])
            while queue:
                key = queue.pop()
                metadata = packages[key][2]
                # Bun writes one platform as a string and several as a list.
                if key in needed or not all(value in metadata.get(field, value) for field, value in
                                            (("os", system), ("cpu", cpu), ("libc", "glibc"))):
                    continue
                needed.add(key)
                needs = {need for field in RUNTIME_FIELDS for need in metadata.get(field, {})}
                # Type definitions never run, so the app does not carry them.
                queue += [found for need in needs if not need.startswith("@types/")
                          for found in [locked_key(packages, key, need)] if found]
            with self.subTest(platform=platform):
                # Copying a package brings the copies nested under it.
                self.assertEqual({re.match(PACKAGE_NAME, key)[0] for key in needed},
                                 {name.replace("{platform}", platform) for name in listed["copied"]})

    # app_commit: the synthetic repository's first commit adds an app path.
    def test_is_the_commit_itself_when_it_changes_an_app_path(self):
        self.write("tools/timeline-app/Example.swift", "// changed native\n")
        native = self.commit()
        self.assertEqual(app_commit(native, self.repo), native)

    def test_is_the_last_app_change_before_later_portable_and_coverage_only_commits(self):
        self.write("scripts/artifact/timeline-service", "# launcher\n")
        native = self.commit()
        self.write("src/example.ts", "// portable change\n")
        self.commit()
        self.write("scripts/ci/edge_build.py", "# coverage only\n")
        self.write("web/bun.lock", "{}\n")
        later = self.commit()
        self.assertEqual(app_commit(later, self.repo), native)
        self.assertEqual(app_commit(self.base, self.repo), self.base)

    def test_deleting_an_app_path_counts(self):
        (self.repo / "tools/timeline-app/Example.swift").unlink()
        deleted = self.commit()
        self.write("src/example.ts", "// portable change\n")
        self.assertEqual(app_commit(self.commit(), self.repo), deleted)

    def test_a_merge_that_brings_in_an_app_change_is_the_app_commit(self):
        self.commit_dependencies()
        self.git("switch", "--quiet", "-c", "feature")
        self.assertTrue(self.change("bun.lock", lambda lock: lock["packages"]["sharp"].__setitem__(3, "sha512-changed")))
        self.git("switch", "--quiet", "main")
        self.write("src/example.ts", "// portable on main\n")
        self.commit()
        self.git("-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "merge", "--quiet", "--no-ff", "-m", "merge", "feature")
        merge = self.git("rev-parse", "HEAD")
        self.write("src/example.ts", "// later portable\n")
        self.assertEqual(app_commit(self.commit(), self.repo), merge)

    def test_refuses_what_it_cannot_decide(self):
        for commit in ("--not-a-sha", "0" * 40):
            with self.subTest(commit=commit), self.assertRaises((ValueError, subprocess.CalledProcessError)):
                app_commit(commit, self.repo)
        (self.repo / "tools/timeline-app/Example.swift").unlink()
        self.commit()
        with self.assertRaises(ValueError):
            # A fresh history with no app path at all.
            self.git("checkout", "--quiet", "--orphan", "bare")
            self.git("rm", "-rf", "--quiet", ".")
            self.write("src/only.ts", "// portable\n")
            app_commit(self.commit(), self.repo)

    def test_command_prints_the_commit_or_fails(self):
        script = str(ROOT / "scripts/ci/native_check.py")
        result = subprocess.run(["python3", script, "app-commit", self.base], cwd=self.repo, capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout, self.base + "\n")
        failed = subprocess.run(["python3", script, "app-commit", "0" * 40], cwd=self.repo, capture_output=True, text=True)
        self.assertNotEqual(failed.returncode, 0)
        self.assertEqual(failed.stdout, "")


if __name__ == "__main__":
    unittest.main()
