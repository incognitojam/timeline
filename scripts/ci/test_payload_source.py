import unittest
from unittest.mock import patch

from payload_source import main, payload_source


class PayloadSourceTests(unittest.TestCase):
    def setUp(self):
        self.commit = "a" * 40
        self.run = {"id": 123, "run_attempt": 2, "head_sha": self.commit, "event": "push",
                    "head_branch": "main", "path": ".github/workflows/trusted-ci.yml", "conclusion": "success"}
        self.source = {"id": 123, "head_sha": self.commit}
        self.artifact = {"name": "service-payload-2", "id": 456, "expired": False, "workflow_run": self.source}
        self.runs = [self.run]
        self.artifacts = {"total_count": 1, "artifacts": [self.artifact]}
        responses = {
            f"actions/workflows/trusted-ci.yml/runs?event=push&branch=main&head_sha={self.commit}&per_page=1":
                {"workflow_runs": self.runs},
            "actions/runs/123/artifacts?name=service-payload-2": self.artifacts,
        }
        api = patch("payload_source.api", side_effect=responses.__getitem__)
        api.start()
        self.addCleanup(api.stop)

    def test_pins_selected_commits_latest_attempt_and_rechecks_before_signing(self):
        self.assertEqual(payload_source(self.commit), ("123", "456"))
        main(self.commit, "123", "456")
        for expected in [("122", "456"), ("123", "455"), ("", "")]:
            with self.subTest(expected=expected), self.assertRaises(SystemExit):
                main(self.commit, *expected)

    def test_rebuilds_missing_or_expired_archives_only_at_selection(self):
        self.artifact["expired"] = True
        self.assertEqual(payload_source(self.commit), ("", ""))
        self.artifacts.update(total_count=0, artifacts=[])
        self.assertEqual(payload_source(self.commit), ("", ""))
        main(self.commit, "", "")
        with self.assertRaises(SystemExit):
            main(self.commit, "123", "456")

    def test_rejects_unverified_runs_and_mismatched_archives(self):
        for record, field, value in [
            (self.run, "conclusion", None), (self.run, "conclusion", "failure"),
            (self.run, "head_sha", "b" * 40), (self.run, "head_branch", "other"),
            (self.run, "event", "pull_request"), (self.run, "path", ".github/workflows/ci.yml"),
            (self.artifacts, "total_count", 2), (self.artifact, "name", "service-payload-1"),
            (self.source, "id", 122), (self.source, "head_sha", "b" * 40),
        ]:
            with self.subTest(field=field, value=value), patch.dict(record, {field: value}), self.assertRaises(ValueError):
                payload_source(self.commit)
        self.runs.clear()
        with self.assertRaises(ValueError):
            payload_source(self.commit)
