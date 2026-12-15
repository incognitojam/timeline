import { A, createMemoryHistory, MemoryRouter, Route, useBeforeLeave } from "@solidjs/router";
import { render } from "@solidjs/testing-library";
import { createQuery, QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import type { ParentProps } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { usePageTiming } from "./page-timing";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(cached = false, confirmLeave?: () => void) {
  const history = createMemoryHistory();
  history.set({ value: "/coding/project/example?session=123", replace: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const data = Promise.withResolvers<string>();
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", send);
  vi.stubGlobal("scrollTo", vi.fn());
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.set(++id, cb) && id);
  vi.stubGlobal("cancelAnimationFrame", (n: number) => frames.delete(n));
  const paint = () => {
    const pending = Array.from(frames.values());
    frames.clear();
    for (const cb of pending) cb(performance.now());
  };
  function Shell(props: ParentProps) {
    usePageTiming(() => true, () => false);
    return <>{props.children}</>;
  }
  function Project() {
    if (confirmLeave) useBeforeLeave((event) => {
      event.preventDefault();
      confirmLeave();
      event.retry(true);
    });
    const query = createQuery(() => ({
      queryKey: ["serviceStatus"],
      initialData: cached ? "cached" : undefined,
      // biome-ignore lint/plugin/require-query-signal: controlled by the test.
      queryFn: () => data.promise,
    }));
    return <><span>{query.data}</span><A href="/contacts?id=123">Leave</A></>;
  }
  const view = render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter history={history} root={Shell}>
        <Route path="/coding/project/:name" component={Project} />
        <Route path="/contacts" component={() => <span>Contacts</span>} />
      </MemoryRouter>
    </QueryClientProvider>
  ));
  return { ...view, data, send, paint };
}

test("waits for initial data and a paint, then reports only the template once", async () => {
  const { findByText, data, send, paint } = mount();
  await findByText("Leave");
  paint();
  paint();
  expect(send).not.toHaveBeenCalled();
  data.resolve("ready");
  await findByText("ready");
  paint();
  paint();
  paint();
  expect(send).toHaveBeenCalledTimes(1);
  const [url, request] = send.mock.calls[0];
  expect(url).toBe("/api/page-timing");
  expect(request.referrerPolicy).toBe("no-referrer");
  expect(JSON.parse(request.body)).toEqual({ route: "/coding/project/:name", durationMs: expect.any(Number) });
});

test("a cached page can paint during refresh and a hidden page is discarded", async () => {
  const { findByText, send, paint } = mount(true);
  await findByText("cached");
  paint();
  paint();
  expect(send).toHaveBeenCalledTimes(1);
  (await findByText("Leave")).click();
  await findByText("Contacts");
  document.dispatchEvent(new Event("visibilitychange"));
  paint();
  paint();
  expect(send).toHaveBeenCalledTimes(1);
});

test("leaving a pending page records only the destination", async () => {
  const { findByText, send, paint } = mount();
  const leave = await findByText("Leave");
  paint();
  leave.click();
  await findByText("Contacts");
  paint();
  paint();
  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(send.mock.calls[0][1].body).route).toBe("/contacts");
});

test("reports navigation from guard acceptance, excluding the confirmation dialog", async () => {
  let now = 500;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const { findByText, send, paint } = mount(false, () => { now += 15_000; });
  (await findByText("Leave")).click();
  await findByText("Contacts");
  now += 80;
  paint();
  paint();
  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({ route: "/contacts", durationMs: 80 });
});
