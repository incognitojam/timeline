import { expect, test } from "bun:test";

test("daily report separates pages from API waits, detects regressions, and keeps log values private", () => {
  const lines = ["truncated", '{"event":"request.complete",'];
  const record = (route: string, durationMs: number, n: number, age = 1, status = 200) => {
    const data = {
      timestamp: new Date(Date.now() - age * 3600_000).toISOString(),
      event: route.startsWith("/api/") ? "request.complete" : "page.ready",
      method: "GET", path: "/api/coding/projects/example/conversations", query: { q: "example" },
      route, durationMs, status,
    };
    for (let i = 0; i < n; i++) lines.push(JSON.stringify(data));
  };
  record("/api/coding/projects/:name/conversations", 30000, 1, 1, 500);
  record("/coding/project/:name", 1200, 3);
  record("/contacts", 100, 20, 25);
  record("/contacts", 700, 20);
  record("/settings", 50, 20, 25);
  record("/settings", 50, 18);
  record("/settings", 700, 1);
  record("/api/mcp/sessions/:id{.+\\.md}", 1200, 3);
  record("/api/stats", 4000, 2);
  record("/api/media/*", 30000, 2);
  record("/api/day", 30000, 3, 200);
  lines.push(JSON.stringify({ ...JSON.parse(lines[2]), route: undefined }));
  const { exitCode, stdout, stderr } = Bun.spawnSync(["python3", "scripts/slow-pages.py"], {
    stdin: Buffer.from(lines.join("\n")),
    env: { ...process.env, MISE_NO_CONFIG: "1" },
  });
  expect(stderr.toString()).toBe("");
  expect(exitCode).toBe(0);
  expect(stdout.toString()).not.toContain("example");
  expect(JSON.parse(stdout.toString())).toMatchObject({
    samples: 48,
    flagged: 4,
    findings: [
      { kind: "API", route: "/api/coding/projects/:name/conversations", requests: 1, errors: 1 },
      { kind: "Page", route: "/contacts", p95Ms: 700, priorP95Ms: 100, regression: true },
      { kind: "Page", route: "/coding/project/:name", slow: 3 },
      { kind: "API", route: "/api/mcp/sessions/:id", slow: 3 },
    ],
  });
});
