import os
from pathlib import Path
import unittest
from unittest.mock import patch

from trusted_ci import matching_pr_run


@patch.dict(os.environ, GITHUB_REPOSITORY="example/timeline")
class PRReuseTests(unittest.TestCase):
    def setUp(self):
        self.head, self.tip, self.merge, self.tree = (char * 40 for char in "abcd")
        repo = {"full_name": "example/timeline"}
        self.pr = {"number": 23, "merge_commit_sha": self.head, "merged_at": "2026-01-01T00:00:00Z",
                   "base": {"ref": "main"}, "head": {"repo": repo, "sha": self.tip}}
        self.ref = {"ref": "refs/pull/23/merge", "sha": self.merge,
                    "path": f"example/timeline/.github/workflows/browser-tests.yml@{self.merge}"}
        self.run = {"id": 123, "head_sha": self.tip, "head_repository": repo, "run_attempt": 1,
                    "path": ".github/workflows/ci.yml", "conclusion": "success",
                    "referenced_workflows": [self.ref]}
        self.jobs = [{"name": name, "conclusion": "success"} for name in (
            "test (static)", "test (frontend)", "test (backend)", "source service boot",
            "browser / browser (workflows 1)", "browser / browser (workflows 2)",
            "browser / browser (workflows 3)",
        )]
        self.responses = {
            f"commits/{self.head}/pulls": [self.pr],
            f"actions/workflows/ci.yml/runs?event=pull_request&head_sha={self.tip}&per_page=1": {"workflow_runs": [self.run]},
            f"git/commits/{self.merge}": {"tree": {"sha": self.tree}},
            "actions/runs/123/attempts/1/jobs?per_page=100": {"jobs": self.jobs},
        }

    def match(self, paths=("web/src/example.ts",)):
        with patch("trusted_ci.api", side_effect=self.responses.__getitem__), \
                patch("trusted_ci.changed_paths", return_value=paths), \
                patch("trusted_ci.git", return_value=self.tree.encode()):
            return matching_pr_run(self.head, Path.cwd())

    def test_matches_the_tree_not_the_branch_tip_or_commit_id(self):
        self.assertEqual(self.match(), 123)
        self.responses[f"git/commits/{self.merge}"]["tree"]["sha"] = "e" * 40
        self.assertIsNone(self.match())

    def test_uncertain_or_untrusted_results_run_again(self):
        for record, field, value in [
            (self.pr, "merge_commit_sha", self.tip), (self.pr["base"], "ref", "other"),
            (self.pr["head"], "repo", {"full_name": "fork/timeline"}),
            (self.run, "path", ".github/workflows/other.yml"), (self.run, "run_attempt", 2),
            (self.run, "conclusion", "cancelled"), (self.run, "conclusion", None),
            (self.run, "referenced_workflows", []), (self.ref, "ref", "refs/pull/24/merge"),
        ]:
            with self.subTest(field=field, value=value), patch.dict(record, {field: value}):
                self.assertIsNone(self.match())
        self.assertIsNone(self.match([".github/workflows/ci.yml"]))

    def test_requires_each_job_to_have_run_successfully(self):
        for job in self.jobs:
            with self.subTest(name=job["name"]), patch.dict(job, conclusion="skipped"):
                self.assertIsNone(self.match())
        self.jobs.pop()
        self.assertIsNone(self.match())
