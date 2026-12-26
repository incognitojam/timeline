/** Run immediately and then once a minute, skipping ticks while the previous check is busy. */
export function minuteCheck(check: (signal: AbortSignal) => Promise<void>, failure: string) {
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
  const timer = setInterval(tick, 60_000);
  return () => {
    clearInterval(timer);
    stop.abort();
    return pending;
  };
}
