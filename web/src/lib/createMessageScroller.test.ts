import { renderHook, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeStream } from "../../test/change-stream";
import { createMessageScroller, type MessagePage, type MessagePageDelta, type MessageScrollerOptions } from "./createMessageScroller";

// Controllable IntersectionObserver: records instances so a test can find the
// observer watching a given sentinel and fire its callback to simulate the
// reader scrolling that sentinel into view.
class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  static reset() {
    MockIntersectionObserver.instances = [];
  }
  static findObserving(el: Element): MockIntersectionObserver | undefined {
    return MockIntersectionObserver.instances.find((o) => o.elements.has(el));
  }
  callback: IntersectionObserverCallback;
  elements = new Set<Element>();
  constructor(cb: IntersectionObserverCallback) {
    this.callback = cb;
    MockIntersectionObserver.instances.push(this);
  }
  observe(el: Element) {
    this.elements.add(el);
  }
  unobserve(el: Element) {
    this.elements.delete(el);
  }
  disconnect() {
    this.elements.clear();
  }
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  trigger(isIntersecting: boolean) {
    this.callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

beforeEach(() => {
  MockIntersectionObserver.reset();
  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// A viewport with a stubbed scrollTo (jsdom doesn't lay out / implement it).
function makeViewport() {
  const el = document.createElement("div");
  el.scrollTo = vi.fn();
  return el;
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function page<T>(over: Partial<MessagePage<T>> & Pick<MessagePage<T>, "items">): MessagePage<T> {
  return { hasBefore: false, hasAfter: false, beforeCursor: null, afterCursor: null, ...over };
}

describe("createMessageScroller", () => {
  it("loads the initial page and exposes its cursor state", async () => {
    const { result } = renderHook(() =>
      createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => page({ items: [1, 2, 3], hasBefore: true, beforeCursor: "b1" }),
        loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
        loadAfter: async () => ({ items: [], hasMore: false, nextCursor: null }),
      })
    );
    result.viewportRef(makeViewport());

    await waitFor(() => expect(result.isLoading()).toBe(false));
    expect(result.items()).toEqual([1, 2, 3]);
    expect(result.hasBefore()).toBe(true);
    expect(result.hasAfter()).toBe(false);
  });

  it("prepends older messages when the top sentinel intersects", async () => {
    const loadBefore = vi.fn(
      async (): Promise<MessagePageDelta<number>> => ({ items: [-1, 0], hasMore: false, nextCursor: null })
    );
    const { result } = renderHook(() =>
      createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => page({ items: [1, 2], hasBefore: true, beforeCursor: "b1" }),
        loadBefore,
        loadAfter: async () => ({ items: [], hasMore: false, nextCursor: null }),
      })
    );
    result.viewportRef(makeViewport());
    const topSentinel = document.createElement("div");
    result.topSentinelRef(topSentinel);

    await waitFor(() => expect(result.isLoading()).toBe(false));
    const observer = await waitFor(() => {
      const o = MockIntersectionObserver.findObserving(topSentinel);
      expect(o).toBeDefined();
      return o;
    });

    observer?.trigger(true);

    await waitFor(() => expect(result.items()).toEqual([-1, 0, 1, 2]));
    expect(loadBefore).toHaveBeenCalledWith("b1");
    expect(result.hasBefore()).toBe(false);
  });

  it("appends newer messages when the bottom sentinel intersects", async () => {
    const loadAfter = vi.fn(
      async (): Promise<MessagePageDelta<number>> => ({ items: [3, 4], hasMore: true, nextCursor: "a2" })
    );
    const { result } = renderHook(() =>
      createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => page({ items: [1, 2], hasAfter: true, afterCursor: "a1" }),
        loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
        loadAfter,
      })
    );
    result.viewportRef(makeViewport());
    const bottomSentinel = document.createElement("div");
    result.bottomSentinelRef(bottomSentinel);

    await waitFor(() => expect(result.isLoading()).toBe(false));
    const observer = await waitFor(() => {
      const o = MockIntersectionObserver.findObserving(bottomSentinel);
      expect(o).toBeDefined();
      return o;
    });

    observer?.trigger(true);

    await waitFor(() => expect(result.items()).toEqual([1, 2, 3, 4]));
    expect(loadAfter).toHaveBeenCalledWith("a1");
    expect(result.hasAfter()).toBe(true);
  });

  it("does not paginate past an exhausted edge", async () => {
    const loadBefore = vi.fn(
      async (): Promise<MessagePageDelta<number>> => ({ items: [], hasMore: false, nextCursor: null })
    );
    const { result } = renderHook(() =>
      createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => page({ items: [1, 2], hasBefore: false }),
        loadBefore,
        loadAfter: async () => ({ items: [], hasMore: false, nextCursor: null }),
      })
    );
    result.viewportRef(makeViewport());
    const topSentinel = document.createElement("div");
    result.topSentinelRef(topSentinel);

    await waitFor(() => expect(result.isLoading()).toBe(false));
    await waitFor(() => expect(MockIntersectionObserver.findObserving(topSentinel)).toBeDefined());

    MockIntersectionObserver.findObserving(topSentinel)?.trigger(true);

    expect(loadBefore).not.toHaveBeenCalled();
  });

  it("reloads from scratch when the key changes", async () => {
    const [key, setKey] = createSignal("a");
    const loadInitial = vi.fn(async (): Promise<MessagePage<string>> => {
      return key() === "a" ? page({ items: ["a1", "a2"] }) : page({ items: ["b1"] });
    });
    const { result } = renderHook(() =>
      createMessageScroller<string>({
        key,
        loadInitial,
        loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
        loadAfter: async () => ({ items: [], hasMore: false, nextCursor: null }),
      })
    );
    result.viewportRef(makeViewport());

    await waitFor(() => expect(result.items()).toEqual(["a1", "a2"]));

    setKey("b");

    await waitFor(() => expect(result.items()).toEqual(["b1"]));
    expect(loadInitial).toHaveBeenCalledTimes(2);
  });

  it("runs onInitialLoad after the first page settles", async () => {
    const onInitialLoad = vi.fn();
    const { result } = renderHook(() =>
      createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => page({ items: [1] }),
        loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
        loadAfter: async () => ({ items: [], hasMore: false, nextCursor: null }),
        onInitialLoad,
      })
    );
    result.viewportRef(makeViewport());

    await waitFor(() => expect(onInitialLoad).toHaveBeenCalledTimes(1));
    expect(onInitialLoad).toHaveBeenCalledWith(result);
  });

  it("surfaces an error from the initial load", async () => {
    const { result } = renderHook(() =>
      createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => {
          throw new Error("boom");
        },
        loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
        loadAfter: async () => ({ items: [], hasMore: false, nextCursor: null }),
      })
    );
    result.viewportRef(makeViewport());

    await waitFor(() => expect(result.isLoading()).toBe(false));
    expect(result.error()).toContain("boom");
    expect(result.items()).toEqual([]);
  });

  it("scrolls the viewport to the live edge on scrollToEnd", async () => {
    const viewport = makeViewport();
    Object.defineProperty(viewport, "scrollHeight", { value: 1234, configurable: true });
    const { result } = renderHook(() =>
      createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => page({ items: [1] }),
        loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
        loadAfter: async () => ({ items: [], hasMore: false, nextCursor: null }),
      })
    );
    result.viewportRef(viewport);

    await waitFor(() => expect(result.isLoading()).toBe(false));
    result.scrollToEnd();

    expect(viewport.scrollTo).toHaveBeenCalledWith({ top: 1234, behavior: "instant" });
  });

  it("scrolls a loaded message into view by id", async () => {
    const viewport = makeViewport();
    const target = document.createElement("div");
    target.id = "event-42";
    target.scrollIntoView = vi.fn();
    viewport.append(target);
    const outsideTarget = document.createElement("div");
    outsideTarget.id = "event-42";
    outsideTarget.scrollIntoView = vi.fn();
    document.body.append(outsideTarget);
    const { result } = renderHook(() =>
      createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => page({ items: [42] }),
        loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
        loadAfter: async () => ({ items: [], hasMore: false, nextCursor: null }),
        messageElementId: (id) => `event-${id}`,
      })
    );
    result.viewportRef(viewport);

    await waitFor(() => expect(result.isLoading()).toBe(false));

    expect(result.scrollToMessage(42, "smooth", "nearest")).toBe(true);
    expect(target.scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "nearest" });
    expect(outsideTarget.scrollIntoView).not.toHaveBeenCalled();

    outsideTarget.remove();
  });

  it("returns false when a message is not loaded", async () => {
    const { result } = renderHook(() =>
      createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => page({ items: [1] }),
        loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
        loadAfter: async () => ({ items: [], hasMore: false, nextCursor: null }),
        messageElementId: (id) => `event-${id}`,
      })
    );
    result.viewportRef(makeViewport());

    await waitFor(() => expect(result.isLoading()).toBe(false));

    expect(result.scrollToMessage(2)).toBe(false);
  });

  it("tracks isAtEnd as the reader scrolls away from and back to the live edge", async () => {
    let scrollHeight = 100;
    const viewport = makeViewport();
    Object.defineProperty(viewport, "scrollHeight", { get: () => scrollHeight, configurable: true });
    Object.defineProperty(viewport, "clientHeight", { value: 100, configurable: true });
    viewport.scrollTop = 0;
    const { result } = renderHook(() =>
      createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => page({ items: [1, 2] }),
        loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
        loadAfter: async () => ({ items: [], hasMore: false, nextCursor: null }),
      })
    );
    result.viewportRef(viewport);

    // Opens pinned to the bottom (nothing to scroll).
    await waitFor(() => expect(result.isAtEnd()).toBe(true));

    // Content grows above the fold and the reader stays scrolled up.
    scrollHeight = 300;
    viewport.dispatchEvent(new Event("scroll"));
    await waitFor(() => expect(result.isAtEnd()).toBe(false));

    // Scrolling back to the bottom re-pins.
    viewport.scrollTop = 200;
    viewport.dispatchEvent(new Event("scroll"));
    await waitFor(() => expect(result.isAtEnd()).toBe(true));
  });

  describe("stored changes", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      ChangeStream.stub();
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    const empty = { items: [], hasMore: false, nextCursor: null };
    function openScroller(options: Partial<MessageScrollerOptions<number>> = {}) {
      const loadAfter = vi.fn<MessageScrollerOptions<number>["loadAfter"]>().mockResolvedValue(empty);
      const hook = renderHook(() => createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => page({ items: [1, 2] }),
        loadBefore: async () => empty,
        loadAfter,
        autoRefetch: { getCursor: (item) => `c${item}` },
        ...options,
      }));
      const viewport = makeViewport();
      hook.result.viewportRef(viewport);
      return { ...hook, loadAfter, viewport };
    }

    it.each(["top", "bottom"] as const)("merges recent rows and anchors the reader with a %s origin", async origin => {
      const row = (id: number, content = "original") => ({ id, content, attachments: [{ id: 42 }], recordings: [{ id: 9 }] });
      const { result, cleanup } = renderHook(() => createMessageScroller({
        key: () => "thread",
        origin,
        loadInitial: async () => page({ items: [row(1), row(2), row(3), row(4)] }),
        loadBefore: async () => empty,
        loadAfter: async () => empty,
        autoRefetch: {
          getCursor: item => String(item.id),
          loadRecent: async loaded => ({ ...empty, keep: loaded.slice(0, 1), items: [row(2, "edited"), row(5), row(4), row(6)] }),
        },
      }));
      const viewport = makeViewport();
      result.viewportRef(viewport);
      Object.defineProperty(viewport, "scrollHeight", { value: 1000 });
      viewport.getBoundingClientRect = () => new DOMRect(0, 0, 300, 200);
      const start = origin === "top" ? 100 : -100;
      viewport.scrollTop = start;
      const anchor = document.createElement("div");
      anchor.id = "message-4";
      anchor.getBoundingClientRect = () => new DOMRect(0, result.items()[1].content === "edited" ? 70 : 30, 100, 40);
      const partial = document.createElement("div");
      partial.id = "message-2";
      partial.getBoundingClientRect = () => new DOMRect(0, -180, 100, 210);
      viewport.append(partial, anchor);
      await vi.advanceTimersByTimeAsync(50);
      const [, edited, , unchanged] = result.items();
      const { attachments, recordings } = unchanged;
      ChangeStream.connections[0].onopen?.();
      await vi.advanceTimersByTimeAsync(50);
      expect(result.items().map(item => item.id)).toEqual([1, 2, 5, 4, 6]);
      expect(result.items()[1]).toBe(edited);
      expect(edited.content).toBe("edited");
      expect(result.items()[3]).toBe(unchanged);
      expect(unchanged.attachments).toBe(attachments);
      expect(unchanged.recordings).toBe(recordings);
      expect(viewport.scrollTop).toBe(start + 40);
      cleanup();
    });

    it("leaves a near-bottom reader alone on unchanged and same-height refreshes", async () => {
      const loadRecent = vi.fn().mockResolvedValueOnce({ ...empty, items: [1, 2], keep: [] })
        .mockResolvedValueOnce({ ...empty, items: [1, 3], keep: [] });
      const { result, viewport, cleanup } = openScroller({ autoRefetch: { getCursor: String, loadRecent } });
      const height = vi.fn(() => 100);
      Object.defineProperty(viewport, "scrollHeight", { get: height });
      viewport.scrollTop = 80;
      await vi.advanceTimersByTimeAsync(50);
      height.mockClear();
      ChangeStream.connections[0].onopen?.();
      await vi.advanceTimersByTimeAsync(100);
      expect(loadRecent).toHaveBeenCalledOnce();
      expect(height).not.toHaveBeenCalled();
      ChangeStream.connections[0].onmessage?.();
      await vi.advanceTimersByTimeAsync(2200);
      expect(result.items()).toEqual([1, 3]);
      expect(viewport.scrollTo).not.toHaveBeenCalled();
      cleanup();
    });

    it("lets a smooth jump settle before positioning a changed live window", async () => {
      const loadRecent = async () => ({ ...empty, items: [1, 2, 3], keep: [] });
      const { result, viewport, cleanup } = openScroller({ autoRefetch: { getCursor: String, loadRecent } });
      Object.defineProperty(viewport, "scrollHeight", { get: () => result.items().length * 100 });
      await vi.advanceTimersByTimeAsync(50);
      result.scrollToEnd("smooth");
      const refresh = result.fetchNewest();
      for (const top of [100, 175, 200]) {
        viewport.scrollTop = top;
        await vi.advanceTimersToNextFrame();
        await Promise.resolve();
        expect(result.items()).toEqual([1, 2]);
      }
      await vi.advanceTimersByTimeAsync(50);
      await refresh;
      expect(viewport.scrollTo).toHaveBeenLastCalledWith({ top: 300, behavior: "instant" });
      cleanup();
    });

    it("applies a change while the reader keeps scrolling", async () => {
      const loadRecent = async () => ({ ...empty, items: [1, 2, 3], keep: [] });
      const { result, viewport, cleanup } = openScroller({ autoRefetch: { getCursor: String, loadRecent } });
      await vi.advanceTimersByTimeAsync(50);
      const scrolling = setInterval(() => { viewport.scrollTop += 1; }, 5);
      const refresh = result.fetchNewest();
      await vi.advanceTimersByTimeAsync(1500);
      expect(result.items()).toEqual([1, 2]);
      await vi.advanceTimersByTimeAsync(1000);
      await refresh;
      expect(result.items()).toEqual([1, 2, 3]);
      clearInterval(scrolling);
      cleanup();
    });

    it("does not fetch an empty live window", async () => {
      const loadRecent = vi.fn().mockResolvedValue(empty);
      const { cleanup } = openScroller({ loadInitial: async () => page({ items: [] }), autoRefetch: { getCursor: String, loadRecent } });
      ChangeStream.connections[0].onopen?.();
      await vi.advanceTimersByTimeAsync(100);
      expect(loadRecent).not.toHaveBeenCalled();
      cleanup();
    });

    function reconnect() {
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      ChangeStream.connections.at(-1)?.onopen?.();
    }

    it("rechecks a top sentinel that intersected during catch-up", async () => {
      const loadBefore = vi.fn().mockResolvedValue(empty);
      const { result, cleanup, loadAfter } = openScroller({
        loadInitial: async () => page({ items: [1, 2], hasBefore: true, beforeCursor: "older" }),
        loadBefore,
      });
      const slow = deferred<MessagePageDelta<number>>();
      loadAfter.mockReturnValueOnce(slow.promise);
      const top = document.createElement("div");
      result.topSentinelRef(top);
      ChangeStream.connections[0].onopen?.();
      await vi.advanceTimersByTimeAsync(50);
      const first = MockIntersectionObserver.findObserving(top);
      first?.trigger(true);
      expect(loadBefore).not.toHaveBeenCalled();
      slow.resolve(empty);
      await vi.advanceTimersByTimeAsync(50);
      const next = MockIntersectionObserver.findObserving(top);
      expect(next).not.toBe(first);
      next?.trigger(true);
      expect(loadBefore).toHaveBeenCalledWith("older");
      cleanup();
    });

    it("positions the initial focus before reading the newest cursor", async () => {
      const positioned = vi.fn();
      const { loadAfter, cleanup } = openScroller({ onInitialLoad: positioned });
      ChangeStream.connections[0].onopen?.();
      await vi.advanceTimersByTimeAsync(60);
      expect(positioned).toHaveBeenCalledBefore(loadAfter);
      cleanup();
    });

    it("drains full pages while pinned and keeps following new messages", async () => {
      const { loadAfter, result, cleanup } = openScroller();
      loadAfter.mockResolvedValueOnce({ items: [3], hasMore: true, nextCursor: "next" })
        .mockResolvedValueOnce({ items: [4], hasMore: true, nextCursor: "last" })
        .mockResolvedValueOnce({ ...empty, items: [5] });
      const [stream] = ChangeStream.connections;
      stream.onopen?.();
      await vi.advanceTimersByTimeAsync(200);
      expect(result.items()).toEqual([1, 2, 3, 4, 5]);
      expect(result.hasAfter()).toBe(false);
      stream.onmessage?.();
      await vi.advanceTimersByTimeAsync(2100);
      expect(loadAfter.mock.calls.map(([cursor]) => cursor)).toEqual(["c2", "next", "last", "c5"]);
      cleanup();
    });

    it("leaves remaining pages to the reader and checks again at the live edge", async () => {
      const { viewport, result, cleanup, loadAfter } = openScroller();
      Object.defineProperty(viewport, "scrollHeight", { value: 2000 });
      const bottom = document.createElement("div");
      result.bottomSentinelRef(bottom);
      loadAfter.mockResolvedValueOnce({ items: [3], hasMore: true, nextCursor: "next" })
        .mockResolvedValueOnce({ ...empty, items: [4] });
      ChangeStream.connections[0].onopen?.();
      await vi.advanceTimersByTimeAsync(2500);
      expect(loadAfter).toHaveBeenCalledOnce();
      MockIntersectionObserver.findObserving(bottom)?.trigger(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(loadAfter.mock.calls.map(([cursor]) => cursor)).toEqual(["c2", "next", "c4"]);
      cleanup();
    });

    it("waits for a manual refresh on the first connection", async () => {
      const { loadAfter, result, cleanup } = openScroller();
      const slow = deferred<MessagePageDelta<number>>();
      loadAfter.mockReturnValueOnce(slow.promise);
      await vi.advanceTimersByTimeAsync(50);
      const manual = result.fetchNewest();
      ChangeStream.connections[0].onopen?.();
      await vi.advanceTimersByTimeAsync(50);
      expect(loadAfter).toHaveBeenCalledOnce();
      expect(loadAfter.mock.calls[0][1]?.aborted).toBe(false);
      slow.resolve(empty);
      await manual;
      await vi.advanceTimersByTimeAsync(50);
      expect(loadAfter).toHaveBeenCalledTimes(2);
      cleanup();
    });

    it("abandons a hung refresh on reconnect and ignores the late response", async () => {
      const { loadAfter, result, cleanup } = openScroller();
      const hung = deferred<MessagePageDelta<number>>();
      loadAfter.mockReturnValueOnce(hung.promise).mockResolvedValueOnce({ ...empty, items: [4] });
      ChangeStream.connections[0].onopen?.();
      await vi.advanceTimersByTimeAsync(100);
      reconnect();
      await vi.advanceTimersByTimeAsync(100);
      expect(result.items()).toEqual([1, 2, 4]);
      expect(loadAfter.mock.calls[0][1]?.aborted).toBe(true);
      hung.resolve({ ...empty, items: [3] });
      await vi.advanceTimersByTimeAsync(50);
      expect(result.items()).toEqual([1, 2, 4]);
      cleanup();
    });

    it("lets a pane that joined after a change recover on the first reconnect", async () => {
      const first = openScroller();
      ChangeStream.connections[0].onopen?.();
      ChangeStream.connections[0].onmessage?.();
      const { loadAfter, result, cleanup } = openScroller();
      loadAfter.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce({ ...empty, items: [3] });
      await vi.advanceTimersByTimeAsync(100);
      reconnect();
      await vi.advanceTimersByTimeAsync(100);
      expect(result.items()).toEqual([1, 2, 3]);
      cleanup();
      first.cleanup();
    });

    it("reports the replacement's failure when a reconnect interrupts a manual refresh", async () => {
      const { loadAfter, result, cleanup } = openScroller();
      ChangeStream.connections[0].onopen?.();
      await vi.advanceTimersByTimeAsync(100);
      loadAfter.mockImplementationOnce((_, signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))))
        .mockRejectedValue(new Error("offline"));
      const manual = expect(result.fetchNewest()).rejects.toThrow("offline");
      await vi.advanceTimersByTimeAsync(0);
      reconnect();
      await vi.advanceTimersByTimeAsync(100);
      await manual;
      cleanup();
    });

    it("stays pinned when a reconnect lands between adding messages and the next frame", async () => {
      const { loadAfter, result, viewport, cleanup } = openScroller();
      Object.defineProperty(viewport, "clientHeight", { value: 100 });
      Object.defineProperty(viewport, "scrollHeight", { get: () => result.items().length * 50 });
      viewport.scrollTo = vi.fn(({ top }: ScrollToOptions) => { viewport.scrollTop = top ?? 0; }) as typeof viewport.scrollTo;
      const next = deferred<MessagePageDelta<number>>();
      loadAfter.mockReturnValueOnce(next.promise);
      ChangeStream.connections[0].onopen?.();
      await vi.advanceTimersByTimeAsync(100);
      next.resolve({ ...empty, items: [3] });
      for (let i = 0; result.items().length < 3 && i < 10; i++) await Promise.resolve();
      reconnect();
      expect(loadAfter.mock.calls[0][1]?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(viewport.scrollTop).toBe(50);
      cleanup();
    });

    it("ignores a failed manual refresh after switching conversations", async () => {
      const [key, setKey] = createSignal("a");
      const { loadAfter, result, cleanup } = openScroller({ key });
      const slow = Promise.withResolvers<MessagePageDelta<number>>();
      loadAfter.mockReturnValueOnce(slow.promise);
      await vi.advanceTimersByTimeAsync(50);
      const manual = result.fetchNewest();
      setKey("b");
      slow.reject(new Error("old conversation"));
      await expect(manual).resolves.toBeUndefined();
      cleanup();
    });

    it("waits for older messages to finish loading before completing a manual refresh", async () => {
      const older = deferred<MessagePageDelta<number>>();
      const { loadAfter, result, cleanup } = openScroller({
        loadInitial: async () => page({ items: [1, 2], hasBefore: true, beforeCursor: "older" }),
        loadBefore: () => older.promise,
      });
      const top = document.createElement("div");
      result.topSentinelRef(top);
      await vi.advanceTimersByTimeAsync(50);
      MockIntersectionObserver.findObserving(top)?.trigger(true);
      const manual = result.fetchNewest();
      expect(loadAfter).not.toHaveBeenCalled();
      older.resolve({ ...empty, items: [0] });
      await vi.advanceTimersByTimeAsync(100);
      await manual;
      expect(loadAfter).toHaveBeenCalledOnce();
      cleanup();
    });

    it("catches up on open, stays quiet through heartbeats and fetches once after a change", async () => {
      const { loadAfter, result, cleanup } = openScroller();
      const [stream] = ChangeStream.connections;
      stream.onopen?.();
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(10_000);
        stream.dispatchEvent(new Event("heartbeat"));
      }
      expect(loadAfter).toHaveBeenCalledOnce();
      loadAfter.mockResolvedValueOnce({ ...empty, items: [3] });
      stream.onmessage?.();
      await vi.advanceTimersByTimeAsync(5000);
      expect(loadAfter).toHaveBeenCalledTimes(2);
      expect(loadAfter).toHaveBeenLastCalledWith("c2", expect.any(AbortSignal));
      expect(result.items()).toEqual([1, 2, 3]);
      cleanup();
    });

    it("waits out a slow fetch and coalesces a burst with one final fetch", async () => {
      const { loadAfter, cleanup } = openScroller();
      const slow = deferred<MessagePageDelta<number>>();
      loadAfter.mockReturnValueOnce(slow.promise);
      const [stream] = ChangeStream.connections;
      stream.onopen?.();
      await vi.advanceTimersByTimeAsync(100);
      stream.onmessage?.();
      await vi.advanceTimersByTimeAsync(3000);
      expect(loadAfter).toHaveBeenCalledOnce();
      slow.resolve({ ...empty, items: [3] });
      await vi.advanceTimersByTimeAsync(50);
      expect(loadAfter).toHaveBeenCalledTimes(2);
      expect(loadAfter).toHaveBeenLastCalledWith("c3", expect.any(AbortSignal));
      stream.onmessage?.();
      await vi.advanceTimersByTimeAsync(1000);
      stream.onmessage?.();
      await vi.advanceTimersByTimeAsync(900);
      expect(loadAfter).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5000);
      expect(loadAfter).toHaveBeenCalledTimes(3);
      cleanup();
    });

    it("retries a failed fetch without another change", async () => {
      const { result, loadAfter, cleanup } = openScroller();
      loadAfter.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ...empty, items: [3] });
      const [stream] = ChangeStream.connections;
      stream.onopen?.();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(result.items()).toEqual([1, 2]);
      expect(result.error()).toBeNull();
      stream.dispatchEvent(new Event("heartbeat"));
      await vi.advanceTimersByTimeAsync(15_050);
      expect(result.items()).toEqual([1, 2, 3]);
      expect(loadAfter).toHaveBeenCalledTimes(2);
      cleanup();
    });

    it("shares one connection, catches up after hiding and stops with the last pane", async () => {
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
      const first = openScroller();
      const streams = ChangeStream.connections;
      streams[0].onopen?.();
      await vi.advanceTimersByTimeAsync(50);
      const second = openScroller();
      await vi.advanceTimersByTimeAsync(50);
      expect(streams).toHaveLength(1);
      expect(first.loadAfter).toHaveBeenCalledOnce();
      expect(second.loadAfter).toHaveBeenCalledOnce();
      streams[0].onmessage?.();
      await vi.advanceTimersByTimeAsync(2050);
      expect(first.loadAfter).toHaveBeenCalledTimes(2);
      expect(second.loadAfter).toHaveBeenCalledTimes(2);
      first.cleanup();
      expect(streams[0].close).not.toHaveBeenCalled();
      streams[0].onmessage?.();
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      expect(streams[0].close).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5000);
      expect(second.loadAfter).toHaveBeenCalledTimes(2);
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      streams[1].onopen?.();
      await vi.advanceTimersByTimeAsync(50);
      expect(second.loadAfter).toHaveBeenCalledTimes(3);
      streams[1].onmessage?.();
      second.cleanup();
      expect(streams[1].close).toHaveBeenCalledOnce();
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(streams).toHaveLength(2);
      expect(second.loadAfter).toHaveBeenCalledTimes(3);
    });

    it("fetchNewest waits for an existing fetch and then requests fresh messages", async () => {
      const { result, cleanup, loadAfter } = openScroller();
      const slow = deferred<MessagePageDelta<number>>();
      loadAfter.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ ...empty, items: [3] });
      ChangeStream.connections[0].onopen?.();
      await vi.advanceTimersByTimeAsync(100);
      const refreshed = result.fetchNewest();
      await vi.advanceTimersByTimeAsync(0);
      expect(loadAfter).toHaveBeenCalledOnce();
      slow.resolve(empty);
      await vi.advanceTimersByTimeAsync(50);
      await refreshed;
      expect(loadAfter).toHaveBeenCalledTimes(2);
      expect(result.items()).toEqual([1, 2, 3]);
      cleanup();
    });

    it("keeps the viewport pinned to the end when auto-refetched messages arrive at the live edge", async () => {
      const viewport = makeViewport();
      Object.defineProperty(viewport, "clientHeight", { value: 100, configurable: true });
      viewport.scrollTop = 0;
      const loadAfter = vi.fn(async (cursor: string): Promise<MessagePageDelta<number>> => {
        if (cursor !== "c2") return { items: [], hasMore: false, nextCursor: null };
        return { items: [3], hasMore: false, nextCursor: null };
      });
      const { result, cleanup } = renderHook(() =>
        createMessageScroller<number>({
          key: () => "k",
          loadInitial: async () => page({ items: [1, 2] }),
          loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
          loadAfter,
          autoRefetch: {
            getCursor: (item) => `c${item}`,
          },
        })
      );
      Object.defineProperty(viewport, "scrollHeight", { get: () => result.items().length * 50 });
      result.viewportRef(viewport);
      ChangeStream.connections[0].onopen?.();

      await vi.advanceTimersByTimeAsync(65);
      expect(result.items()).toEqual([1, 2, 3]);
      expect(viewport.scrollTo).toHaveBeenCalledWith({ top: 50, behavior: "instant" });

      cleanup();
    });

    it("preserves scrollTop when auto-refetched messages arrive while the reader is away from the end", async () => {
      let scrollHeight = 300;
      const viewport = makeViewport();
      Object.defineProperty(viewport, "scrollHeight", { get: () => scrollHeight, configurable: true });
      Object.defineProperty(viewport, "clientHeight", { value: 100, configurable: true });
      viewport.scrollTop = 50;
      const loadAfter = vi.fn(async (cursor: string): Promise<MessagePageDelta<number>> => {
        if (cursor !== "c2") return { items: [], hasMore: false, nextCursor: null };
        scrollHeight = 350;
        viewport.scrollTop = 75; // The reader moved while the request was in flight.
        return { items: [3], hasMore: false, nextCursor: null };
      });
      const { result, cleanup } = renderHook(() =>
        createMessageScroller<number>({
          key: () => "k",
          loadInitial: async () => page({ items: [1, 2] }),
          loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
          loadAfter,
          autoRefetch: {
            getCursor: (item) => `c${item}`,
          },
        })
      );
      result.viewportRef(viewport);
      ChangeStream.connections[0].onopen?.();

      await vi.advanceTimersByTimeAsync(65);
      expect(result.items()).toEqual([1, 2, 3]);
      await vi.advanceTimersByTimeAsync(32);

      expect(viewport.scrollTop).toBe(75);
      expect(viewport.scrollTo).not.toHaveBeenCalled();
      cleanup();
    });

    it("waits for pagination to reach the live edge before checking the newest cursor", async () => {
      const newer = deferred<MessagePageDelta<number>>();
      const loadAfter = vi.fn().mockReturnValueOnce(newer.promise).mockResolvedValue(empty);
      const { result, cleanup } = renderHook(() => createMessageScroller<number>({
        key: () => "k",
        loadInitial: async () => page({ items: [1, 2], hasAfter: true, afterCursor: "a1" }),
        loadBefore: async () => empty,
        loadAfter,
        autoRefetch: { getCursor: (item) => `c${item}` },
      }));
      result.viewportRef(makeViewport());
      const bottom = document.createElement("div");
      result.bottomSentinelRef(bottom);
      const [stream] = ChangeStream.connections;
      stream.onopen?.();
      await vi.advanceTimersByTimeAsync(50);
      expect(loadAfter).not.toHaveBeenCalled();

      MockIntersectionObserver.findObserving(bottom)?.trigger(true);
      stream.onmessage?.();
      await vi.advanceTimersByTimeAsync(5000);
      expect(loadAfter.mock.calls).toEqual([["a1"]]);
      newer.resolve({ ...empty, items: [3] });
      await vi.advanceTimersByTimeAsync(50);
      expect(loadAfter.mock.calls).toEqual([["a1"], ["c3", expect.any(AbortSignal)]]);
      cleanup();
    });

    it("does not auto-refetch when the newest item has no cursor", async () => {
      const loadAfter = vi.fn(
        async (): Promise<MessagePageDelta<number>> => ({ items: [], hasMore: false, nextCursor: null })
      );
      const { result, cleanup } = renderHook(() =>
        createMessageScroller<number>({
          key: () => "k",
          loadInitial: async () => page({ items: [1, 2] }),
          loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
          loadAfter,
          autoRefetch: {
            getCursor: () => null,
          },
        })
      );
      result.viewportRef(makeViewport());
      ChangeStream.connections[0].onopen?.();

      await vi.advanceTimersByTimeAsync(0);
      expect(result.isLoading()).toBe(false);
      await vi.advanceTimersByTimeAsync(65);

      expect(loadAfter).not.toHaveBeenCalled();
      cleanup();
    });

    it("ignores stale auto-refetch responses after the key changes", async () => {
      const [key, setKey] = createSignal("a");
      const staleAfter = deferred<MessagePageDelta<number>>();
      const loadAfter = vi.fn(async (cursor: string): Promise<MessagePageDelta<number>> => {
        if (cursor === "c2") return staleAfter.promise;
        return { items: [], hasMore: false, nextCursor: null };
      });
      const { result, cleanup } = renderHook(() =>
        createMessageScroller<number>({
          key,
          loadInitial: async () => key() === "a" ? page({ items: [1, 2] }) : page({ items: [10, 20] }),
          loadBefore: async () => ({ items: [], hasMore: false, nextCursor: null }),
          loadAfter,
          autoRefetch: {
            getCursor: (item) => `c${item}`,
          },
        })
      );
      result.viewportRef(makeViewport());
      ChangeStream.connections[0].onopen?.();

      await vi.advanceTimersByTimeAsync(50);
      expect(loadAfter).toHaveBeenCalledWith("c2", expect.any(AbortSignal));
      setKey("b");
      await vi.advanceTimersByTimeAsync(0);
      expect(result.items()).toEqual([10, 20]);

      staleAfter.resolve({ items: [3], hasMore: false, nextCursor: null });
      await vi.advanceTimersByTimeAsync(32);

      expect(result.items()).toEqual([10, 20]);
      cleanup();
    });
  });
});
