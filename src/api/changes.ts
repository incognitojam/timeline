import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { openReadonlyTimelineDb } from "../db/readonly";

export function changeStream(c: Context) {
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async stream => {
    const signal = c.req.raw.signal;
    if (signal.aborted) return;
    using db = openReadonlyTimelineDb();
    const version = db.query("PRAGMA data_version");
    let previous = version.values()[0][0];
    let ticks = 0;
    const done = Promise.withResolvers<void>();
    const stop = () => done.resolve();
    stream.onAbort(stop);
    signal.addEventListener("abort", stop);
    const heartbeat = { event: "heartbeat", data: "" };
    void stream.writeSSE(heartbeat);
    const timer = setInterval(() => {
      try {
        const current = version.values()[0][0];
        if (current === previous && ++ticks < 10) return;
        void stream.writeSSE(current === previous ? heartbeat : { data: "" });
        ticks = 0;
        previous = current;
      } catch (error) {
        done.reject(error);
      }
    }, 1000);
    await done.promise.finally(() => {
      clearInterval(timer);
      signal.removeEventListener("abort", stop);
    });
  });
}
