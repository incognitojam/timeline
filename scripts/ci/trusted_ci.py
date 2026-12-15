"""Choose post-merge coverage. Missing evidence always requests the check."""

import json
import os
from pathlib import Path
import subprocess

from native_check import detect, git


def api(path: str):
    result = subprocess.run(
        ["gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"],
        capture_output=True, check=True, timeout=15,
    )
    return json.loads(result.stdout)


def native_required(head: str, root: Path) -> tuple[bool, str]:
    # A green push either ran the Mac job or already proved its native inputs
    # unchanged. Never use a newer push or a successful run on another branch.
    runs = api("actions/workflows/trusted-ci.yml/runs?event=push&branch=main&status=success&per_page=50")
    green = {run["head_sha"] for run in runs["workflow_runs"]}
    history = git(root, "rev-list", "--first-parent", "--skip=1", "--max-count=50", head)
    for base in history.decode("ascii").splitlines():
        if base in green:
            required, reason = detect(base, head, root)
            return required, f"since {base}: {reason}"
    return True, "no recent successful main ancestor"


def main():
    try:
        nightly = api("actions/workflows/nightly-ci.yml/runs?event=schedule&branch=main&status=completed&per_page=1")
        runs = nightly["workflow_runs"]
        if runs and runs[0]["conclusion"] != "success":
            print("Last nightly run did not pass. Running all checks.")
            return
        required, reason = native_required(os.environ["GITHUB_SHA"], Path.cwd())
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as error:
        required, reason = True, f"could not establish a baseline ({type(error).__name__})"
    print(f"Native check: {required}; {reason}")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(f"native={str(required).lower()}", file=output)


if __name__ == "__main__":
    main()
