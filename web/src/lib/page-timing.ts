import { useCurrentMatches, useIsRouting, useLocation } from "@solidjs/router";
import { useQueryClient } from "@tanstack/solid-query";
import { type Accessor, createEffect, on, onCleanup } from "solid-js";
import { ROUTES } from "./routes";

const pages = new Set<string>(Object.values(ROUTES));

// Approximate readiness by a paint after visible queries have initial data.
// A cached page can paint while its refresh is still running.
export function usePageTiming(visible: Accessor<boolean>, checkingAuth: Accessor<boolean>) {
  const location = useLocation();
  const matches = useCurrentMatches();
  const client = useQueryClient();
  let start = document.hidden ? undefined : 0;
  const routing = useIsRouting();
  // Routing starts after leave guards accept the navigation. Clear the start
  // on completion even for a hash change that never triggers a page sample.
  createEffect(on(routing, (active) => {
    start = active ? performance.now() : undefined;
  }, { defer: true }));

  createEffect(on([() => location.pathname, () => location.search, visible, checkingAuth], () => {
    if (checkingAuth()) return;
    const route = matches().at(-1)?.route.originalPath;
    const since = start ?? performance.now();
    start = undefined;
    if (!visible() || !route || !pages.has(route) || document.hidden) return;

    let frame: number;
    let unsubscribe: (() => void) | undefined;
    const stop = () => {
      document.removeEventListener("visibilitychange", stop);
      cancelAnimationFrame(frame);
      unsubscribe?.();
    };
    const pending = () => client.isFetching({
      type: "active",
      predicate: (q) => q.state.data === undefined,
    }) > 0;
    function check() {
      if (pending()) {
        unsubscribe = client.getQueryCache().subscribe(() => {
          if (pending()) return;
          unsubscribe?.();
          frame = requestAnimationFrame(check);
        });
        return;
      }
      frame = requestAnimationFrame(() => {
        if (pending()) return check();
        stop();
        const durationMs = Math.round(performance.now() - since);
        if (document.hidden || durationMs > 600_000) return;
        // Best effort. Telemetry must never change login state or interrupt navigation.
        void fetch("/api/page-timing", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          referrerPolicy: "no-referrer",
          body: JSON.stringify({ route, durationMs }),
        }).catch(() => {});
      });
    }
    document.addEventListener("visibilitychange", stop);
    frame = requestAnimationFrame(check);
    onCleanup(stop);
  }));
}
