"""Pin the selected commit's unsigned archive and recheck it before signing."""

import sys

from trusted_ci import api


def payload_source(commit: str) -> tuple[str, str]:
    # The newest green commit can differ from the push that woke the publisher.
    runs = api(f"actions/workflows/trusted-ci.yml/runs?event=push&branch=main&head_sha={commit}&per_page=1")
    if not runs["workflow_runs"]:
        raise ValueError(f"No Trusted CI push for {commit}")
    run = runs["workflow_runs"][0]
    if (run["head_sha"] != commit or run["event"] != "push" or run["head_branch"] != "main"
            or run["path"] != ".github/workflows/trusted-ci.yml" or run["conclusion"] != "success"):
        raise ValueError(f"Trusted CI has not passed on main for {commit}")

    name = f"service-payload-{run['run_attempt']}"
    artifacts = api(f"actions/runs/{run['id']}/artifacts?name={name}")
    if artifacts["total_count"] == 0 and not artifacts["artifacts"]:
        return "", ""
    if artifacts["total_count"] != 1 or len(artifacts["artifacts"]) != 1:
        raise ValueError("Ambiguous service payload artifact")
    artifact = artifacts["artifacts"][0]
    source = artifact["workflow_run"]
    if artifact["name"] != name or source["id"] != run["id"] or source["head_sha"] != commit:
        raise ValueError("Service payload does not belong to the selected Trusted CI run")
    if artifact["expired"]:
        return "", ""
    return str(run["id"]), str(artifact["id"])


def main(commit: str, *expected: str):
    run, artifact = payload_source(commit)
    if expected:
        if expected != (run, artifact):
            sys.exit("Trusted CI payload changed after selection")
    elif artifact:
        print(f"run-id={run}")
        print(f"artifact-id={artifact}")
    else:
        print("No current CI archive. Building the selected commit.", file=sys.stderr)


if __name__ == "__main__":
    main(*sys.argv[1:])
