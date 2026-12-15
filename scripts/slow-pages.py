"""Summarize the host service log in place. Output only route templates and totals."""
import json
import math
import re
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone


def p95(times):
    return sorted(times)[math.ceil(len(times) * 0.95) - 1]


def report(lines, now):
    today = now - timedelta(days=1)
    baseline = today - timedelta(days=7)
    prefix = '{"timestamp":"'
    cutoff = prefix + baseline.date().isoformat()
    groups = defaultdict(lambda: ([], [], []))
    for line in lines:
        if '"request.complete"' not in line and '"page.ready"' not in line:
            continue
        try:
            raw = line[line.index("{"):]
            if raw.startswith(prefix) and raw < cutoff:
                continue
            entry = json.loads(raw)
            if not isinstance(entry, dict):
                continue
            timestamp = datetime.fromisoformat(entry["timestamp"].replace("Z", "+00:00"))
            if not baseline <= timestamp <= now:
                continue
            # Hono permits regex constraints on named parameters.
            route = re.sub(r"(:[a-zA-Z_]+)\{[^{}]*\}", r"\1", entry["route"])
            duration = entry["durationMs"]
            if type(duration) is not int or duration < 0 or not re.fullmatch(r"/[a-zA-Z0-9:/_*-]*", route):
                continue
            if entry.get("event") == "request.complete" and entry.get("method") == "GET":
                if not route.startswith("/api/") or route.startswith("/api/media/") or route.endswith("/audio"):
                    continue
                status = entry["status"]
                if type(status) is not int:
                    continue
                kind = "API"
            elif entry.get("event") == "page.ready" and not route.startswith("/api/"):
                kind, status = "Page", 200
            else:
                continue
        except (ValueError, TypeError, KeyError, AttributeError):
            continue

        current, previous, errors = groups[kind, route]
        if timestamp >= today:
            current.append(duration)
            if status >= 500 or status == 408:
                errors.append(duration)
        else:
            previous.append(duration)

    findings = []
    samples = 0
    for (kind, route), (current, previous, errors) in groups.items():
        if not current:
            continue
        samples += len(current)
        slow = sum(ms >= 1000 for ms in current)
        high = p95(current)
        prior = p95(previous) if len(previous) >= 20 and len(current) >= 20 else None
        regression = prior is not None and high >= max(2 * prior, prior + 500)
        if not (errors or slow >= 3 or max(current) >= 10000 or regression):
            continue
        row = dict(kind=kind, route=route, requests=len(current), slow=slow, errors=len(errors),
                   p95Ms=high, maxMs=max(current), priorP95Ms=prior, regression=regression)
        findings.append((len(errors), regression, sum(ms for ms in current if ms >= 1000), row))
    findings.sort(key=lambda item: item[:3], reverse=True)
    return dict(samples=samples, flagged=len(findings), findings=[item[-1] for item in findings[:10]])


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8", errors="replace") if len(sys.argv) > 1 else sys.stdin as log:
        print(json.dumps(report(log, datetime.now(timezone.utc))))
