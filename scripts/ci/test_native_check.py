import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from native_check import app_commit, app_path, detect, native_path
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
        self.assertNotIn("native=false", output.read_text())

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
                     "package.json", "bun.lock", "mise.toml", "scripts/build-service-artifact.ts",
                     ".github/workflows/macos-dmg.yml"]:
            with self.subTest(path=path):
                self.assertTrue(app_path(path))
        for path in ["src/lib/background-priority.ts", "web/bun.lock", "scripts/ci/native_check.py",
                     ".github/workflows/edge.yml", "tools/timeline-recall/main.swift", "src/service.ts"]:
            with self.subTest(path=path):
                self.assertFalse(app_path(path))
                self.assertTrue(native_path(path) or path == "src/service.ts")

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
        self.git("switch", "--quiet", "-c", "feature")
        self.write("package.json", "{}\n")
        self.commit()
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
