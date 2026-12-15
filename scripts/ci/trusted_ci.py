"""Choose post-merge coverage. Missing evidence always requests the check."""

import json
import os
from pathlib import Path
import re
import subprocess

from native_check import changed_paths, detect, git


PR_JOBS = {
    "test (static)", "test (backend)", "test (frontend)", "source service boot",
    *(f"browser / browser (workflows {i})" for i in range(1, 4)),
}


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


def matching_pr_run(head: str, root: Path) -> int | None:
    """Only reuse tests from the repository's own CI on the exact merged tree."""
    if any(path.startswith(".github/") for path in changed_paths(root, f"{head}^", head)):
        return None
    repo = os.environ["GITHUB_REPOSITORY"]
    pulls = [pr for pr in api(f"commits/{head}/pulls")
             if pr["merge_commit_sha"] == head and pr["merged_at"] and pr["base"]["ref"] == "main"]
    if len(pulls) != 1 or pulls[0]["head"]["repo"]["full_name"] != repo:
        return None
    pr = pulls[0]
    tip = pr["head"]["sha"]
    runs = api(f"actions/workflows/ci.yml/runs?event=pull_request&head_sha={tip}&per_page=1")["workflow_runs"]
    if not runs:
        return None
    run = runs[0]
    if (run["conclusion"] != "success" or run["run_attempt"] != 1 or run["head_sha"] != tip or
            run["head_repository"]["full_name"] != repo or run["path"] != ".github/workflows/ci.yml"):
        return None

    # The run's head_sha is the branch tip. Local reusable workflows record
    # the synthetic merge commit that actions/checkout actually tested.
    refs = run["referenced_workflows"]
    merge = next((ref["sha"] for ref in refs
                  if ref["path"] == f"{repo}/.github/workflows/browser-tests.yml@{ref['sha']}"), "")
    if not re.fullmatch(r"[0-9a-f]{40}", merge) or any(
            ref["sha"] != merge or ref["ref"] != f"refs/pull/{pr['number']}/merge" for ref in refs):
        return None
    tested = api(f"git/commits/{merge}")
    if tested["tree"]["sha"] != git(root, "rev-parse", f"{head}^{{tree}}").decode().strip():
        return None
    jobs = api(f"actions/runs/{run['id']}/attempts/1/jobs?per_page=100")["jobs"]
    passed = {job["name"] for job in jobs if job["conclusion"] == "success"}
    return run["id"] if PR_JOBS <= passed else None


def main():
    try:
        nightly = api("actions/workflows/nightly-ci.yml/runs?event=schedule&branch=main&status=completed&per_page=1")
        runs = nightly["workflow_runs"]
        if runs and runs[0]["conclusion"] != "success":
            print("Last nightly run did not pass. Running all checks.")
            return
        head = os.environ["GITHUB_SHA"]
        required, reason = native_required(head, Path.cwd())
        run = matching_pr_run(head, Path.cwd())
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as error:
        print(f"Could not verify coverage ({type(error).__name__}). Running all checks.")
        return
    print(f"Native check: {required}; {reason}")
    print(f"Reusing PR checks from run {run}" if run else "No matching PR checks. Running Linux suites.")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(f"native={str(required).lower()}", file=output)
        print(f"reuse={str(run is not None).lower()}", file=output)


if __name__ == "__main__":
    main()
