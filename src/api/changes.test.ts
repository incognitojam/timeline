import { expect, jest, test } from "bun:test";
import { getDb } from "../db/schema";
import { app } from "./index";

test("each page receives commits until it disconnects", async () => {
  jest.useFakeTimers();
  const db = getDb();
  const abort = new AbortController();
  try {
    const connect = async (signal?: AbortSignal) => {
      const response = await app.request("/api/changes", { signal });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("text/event-stream");
      const reader = response.body!.getReader();
      const read = async () => new TextDecoder().decode((await reader.read()).value);
      expect(await read()).toBe("event: heartbeat\ndata: \n\n");
      return { reader, read };
    };
    const first = await connect(abort.signal);
    const second = await connect();
    expect(jest.getTimerCount()).toBe(2);

    // An idle database sends only heartbeats, never a change.
    jest.advanceTimersByTime(10_000);
    for (const page of [first, second]) expect(await page.read()).toBe("event: heartbeat\ndata: \n\n");

    const row = db.run("INSERT INTO contacts (display_name) VALUES ('Example')");
    jest.advanceTimersByTime(1000);
    for (const page of [first, second]) expect(await page.read()).toBe("data: \n\n");

    abort.abort();
    expect((await first.reader.read()).done).toBe(true);
    expect(jest.getTimerCount()).toBe(1);
    db.run("DELETE FROM contacts WHERE id = ?", [row.lastInsertRowid]);
    jest.advanceTimersByTime(1000);
    expect(await second.read()).toBe("data: \n\n");
    await second.reader.cancel();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});
