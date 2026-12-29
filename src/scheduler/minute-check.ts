/** Run immediately and then at the configured interval, skipping ticks while the previous check is busy. */
export function minuteCheck(check: (signal: AbortSignal) => Promise<void>, failure: string, interval = 60_000) {
  const stop = new AbortController();
  let pending: Promise<void> | undefined;
  const tick = () => {
    if (pending) return;
    pending = check(stop.signal).catch(() => {
      // Transport exceptions can include the private webhook URL.
      if (!stop.signal.aborted) console.error(failure);
    }).finally(() => { pending = undefined; });
  };
  tick();
  const timer = setInterval(tick, interval);
  return () => {
    clearInterval(timer);
    stop.abort();
    return pending;
  };
}
