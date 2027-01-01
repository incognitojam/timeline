import { type Accessor, createEffect, createSignal, on, onCleanup } from "solid-js";
import { CHANGE_REFRESH_INTERVAL_MS, CHANGE_RETRY_DELAY_MS, useTimelineChanges } from "./timeline-changes";

/**
 * Headless bidirectional-pagination + scroll engine for conversation
 * transcripts. Owns the loaded window, the older/newer cursor state, the
 * IntersectionObserver sentinels that prefetch on scroll, and the scroll-
 * position bookkeeping that keeps the reader's place when pages are prepended
 * or appended.
 *
 * Consumers supply the source-specific fetches (different API param shapes,
 * identity-cache population, etc.) and the scroller drives the rest. The
 * primitive is generic over the item type so it stays decoupled from
 * TimelineEvent; per-page side data (attachments, breadcrumbs) is the
 * consumer's to accumulate inside the load callbacks.
 *
 * Inspired by shadcn's MessageScroller.
 */

/** Full initial window for a conversation. */
export interface MessagePage<T> {
  items: T[];
  hasBefore: boolean;
  hasAfter: boolean;
  beforeCursor: string | null;
  afterCursor: string | null;
}

/** An older (prepended) or newer (appended) page. */
export interface MessagePageDelta<T> {
  items: T[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface MessageScrollerOptions<T> {
  /**
   * Reactive reload key. When it changes the list is torn down and reloaded
   * from {@link loadInitial} — e.g. `() => `${source()}-${title()}`` or
   * `() => props.pane.id`.
   */
  key: Accessor<unknown>;
  /** A column-reverse viewport measures scrollTop up from the bottom. */
  origin?: "top" | "bottom";
  /** Load the initial window for the current key. */
  loadInitial: () => Promise<MessagePage<T>>;
  /** Load older items, prepended above the current window. */
  loadBefore: (cursor: string) => Promise<MessagePageDelta<T>>;
  /** A refresh supplies its own signal so it never joins an older pagination request. */
  loadAfter: (cursor: string, signal?: AbortSignal) => Promise<MessagePageDelta<T>>;
  /**
   * Runs once after the initial page has painted (the sentinels and items are
   * in the DOM). Use it to settle the viewport — scroll to a focused message,
   * or call `scroller.scrollToEnd()` to open at the live edge.
   */
  onInitialLoad?: (scroller: MessageScroller<T>) => void;
  /**
   * Maps an application message id to the DOM id rendered for that message.
   * Used by `scrollToMessage`. Default: `message-${id}`.
   */
  messageElementId?: (id: string | number) => string;
  /** How far outside the viewport to begin prefetching. Default `"500px"`. */
  rootMargin?: string;
  /** Check for new messages on stored changes while the loaded window is at the live edge. */
  autoRefetch?: {
    getCursor: (item: T) => string | null;
    /** Distance from the bottom that still counts as pinned. Default `32`. */
    stickToEndThresholdPx?: number;
  };
}

export interface MessageScroller<T> {
  items: Accessor<T[]>;
  isLoading: Accessor<boolean>;
  isLoadingBefore: Accessor<boolean>;
  isLoadingAfter: Accessor<boolean>;
  hasBefore: Accessor<boolean>;
  hasAfter: Accessor<boolean>;
  /**
   * Whether the viewport is pinned to the bottom of the loaded content (within
   * the stick-to-end threshold). Drives a jump-to-latest control: hide it when
   * the reader is already at the live edge, show it when they've scrolled up.
   */
  isAtEnd: Accessor<boolean>;
  error: Accessor<string | null>;
  /** Attach to the scrollable viewport element. */
  viewportRef: (el: HTMLElement) => void;
  /** Attach to a zero-height sentinel rendered above the first item. */
  topSentinelRef: (el: HTMLElement) => void;
  /** Attach to a zero-height sentinel rendered below the last item. */
  bottomSentinelRef: (el: HTMLElement) => void;
  /** Jump the viewport to the newest item. */
  scrollToEnd: (behavior?: ScrollBehavior) => void;
  /** Jump the viewport to the oldest item. */
  scrollToStart: (behavior?: ScrollBehavior) => void;
  /** Scroll a rendered message into view. Returns false if it is not loaded. */
  scrollToMessage: (id: string | number, behavior?: ScrollBehavior, block?: ScrollLogicalPosition) => boolean;
  /**
   * Fetch messages newer than the newest loaded one now, after any fetch already in flight.
   * Rejects with the fetch's error; does nothing when the window isn't at the live edge.
   */
  fetchNewest: () => Promise<void>;
}

// rAF where available (browser), falling back to a macrotask under jsdom so
// the post-load scroll/observer wiring still runs in tests.
const raf: (cb: () => void) => void =
  typeof requestAnimationFrame !== "undefined" ? (cb) => requestAnimationFrame(cb) : (cb) => setTimeout(cb, 0);

/** Run `fn` after the next paint, once the latest DOM mutations are laid out. */
function afterPaint(fn: () => void): void {
  raf(() => raf(fn));
}

export function createMessageScroller<T>(options: MessageScrollerOptions<T>): MessageScroller<T> {
  const rootMargin = options.rootMargin ?? "500px";
  const messageElementId = options.messageElementId ?? ((id: string | number) => `message-${id}`);

  const [items, setItems] = createSignal<T[]>([]);
  const [initial, setInitial] = createSignal<"loading" | "positioning" | "ready">("loading");
  const [loadingBefore, setLoadingBefore] = createSignal<Promise<void>>();
  const [isLoadingAfter, setIsLoadingAfter] = createSignal(false);
  const [beforeCursor, setBeforeCursor] = createSignal<string | null>(null);
  const [afterCursor, setAfterCursor] = createSignal<string | null>(null);
  const [hasBefore, setHasBefore] = createSignal(false);
  const [hasAfter, setHasAfter] = createSignal(false);
  const [isAtEnd, setIsAtEnd] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);

  let viewportEl: HTMLElement | undefined;
  let topSentinelEl: HTMLElement | undefined;
  let bottomSentinelEl: HTMLElement | undefined;
  let topObserver: IntersectionObserver | undefined;
  let bottomObserver: IntersectionObserver | undefined;
  const [inFlight, setInFlight] = createSignal<{ promise: Promise<void>; controller: AbortController }>();
  let loadGeneration = 0;
  let scrollRafScheduled = false;

  const bottomOrigin = options.origin === "bottom";
  const bottomOffset = (el: HTMLElement) => bottomOrigin ? 0 : el.scrollHeight - el.clientHeight;
  const topOffset = (el: HTMLElement) => bottomOrigin ? el.clientHeight - el.scrollHeight : 0;
  const positionFromTop = (el: HTMLElement) => el.scrollTop - topOffset(el);

  const isPinnedToEnd = (viewport: HTMLElement): boolean => {
    const threshold = options.autoRefetch?.stickToEndThresholdPx ?? 32;
    return bottomOffset(viewport) - viewport.scrollTop <= threshold;
  };

  const updateIsAtEnd = () => {
    if (viewportEl) setIsAtEnd(isPinnedToEnd(viewportEl));
  };

  // rAF-throttle scroll updates so streaming/momentum scrolling doesn't churn
  // the signal once per scroll event.
  const onViewportScroll = () => {
    if (scrollRafScheduled) return;
    scrollRafScheduled = true;
    raf(() => {
      scrollRafScheduled = false;
      updateIsAtEnd();
    });
  };

  const isCurrentGeneration = (generation: number): boolean => generation === loadGeneration;

  const disconnectObservers = () => {
    topObserver?.disconnect();
    bottomObserver?.disconnect();
    topObserver = undefined;
    bottomObserver = undefined;
  };

  const connectObservers = () => {
    const viewport = viewportEl;
    if (!viewport) return;
    if (topSentinelEl) {
      topObserver = new IntersectionObserver(
        (entries) => {
          if (entries[0]?.isIntersecting) void loadBefore();
        },
        { root: viewport, rootMargin }
      );
      topObserver.observe(topSentinelEl);
    }
    if (bottomSentinelEl) {
      bottomObserver = new IntersectionObserver(
        (entries) => {
          if (entries[0]?.isIntersecting) void loadAfter();
        },
        { root: viewport, rootMargin }
      );
      bottomObserver.observe(bottomSentinelEl);
    }
  };

  // In a bottom-origin viewport, prepended content is already above the scroll origin.
  const loadBefore = async () => {
    const cursor = beforeCursor();
    const viewport = viewportEl;
    if (!cursor || loadingBefore() || inFlight() || !hasBefore() || !viewport) return;

    const done = Promise.withResolvers<void>();
    setLoadingBefore(done.promise);
    const scrollHeightBefore = viewport.scrollHeight;
    const generation = loadGeneration;
    try {
      const delta = await options.loadBefore(cursor);
      if (!isCurrentGeneration(generation)) return;
      setItems((prev) => [...delta.items, ...prev]);
      setHasBefore(delta.hasMore);
      setBeforeCursor(delta.nextCursor);
      await new Promise<void>(raf);
      if (isCurrentGeneration(generation) && !bottomOrigin) viewport.scrollTop += viewport.scrollHeight - scrollHeightBefore;
    } catch (e) {
      if (isCurrentGeneration(generation)) setError(String(e));
    } finally {
      if (isCurrentGeneration(generation)) setLoadingBefore(undefined);
      done.resolve();
    }
  };

  // Preserve the distance from the top when newer messages arrive below the reader.
  const loadAfter = async () => {
    const cursor = afterCursor();
    const viewport = viewportEl;
    if (!cursor || isLoadingAfter() || inFlight() || !hasAfter() || !viewport) return;

    setIsLoadingAfter(true);
    const generation = loadGeneration;
    try {
      const delta = await options.loadAfter(cursor);
      if (!isCurrentGeneration(generation)) return;
      // Capture right before the DOM update to minimize drift from momentum scrolling.
      const positionBefore = positionFromTop(viewport);
      setItems((prev) => [...prev, ...delta.items]);
      setHasAfter(delta.hasMore);
      setAfterCursor(delta.nextCursor);
      raf(() => {
        if (!isCurrentGeneration(generation)) return;
        setIsLoadingAfter(false);
        viewport.scrollTop = topOffset(viewport) + positionBefore;
        updateIsAtEnd();
      });
    } catch (e) {
      if (!isCurrentGeneration(generation)) return;
      setError(String(e));
      setIsLoadingAfter(false);
    }
  };

  const appendNewest = async (viewport: HTMLElement, cursor: string, signal: AbortSignal) => {
    const generation = loadGeneration;
    while (!signal.aborted) {
      const delta = await options.loadAfter(cursor, signal);
      if (signal.aborted || !delta.items.length) return;
      const pinned = isPinnedToEnd(viewport);
      const positionBefore = positionFromTop(viewport);
      setItems((prev) => [...prev, ...delta.items]);
      await new Promise<void>(raf);
      // The messages are already in the page, so settle the reader's position even after a reconnect.
      if (!isCurrentGeneration(generation)) return;
      if (pinned) viewport.scrollTo({ top: bottomOffset(viewport), behavior: "instant" });
      else viewport.scrollTop = topOffset(viewport) + positionBefore;
      updateIsAtEnd();
      if (signal.aborted || !delta.hasMore || !delta.nextCursor) return;
      if (!pinned) {
        setAfterCursor(delta.nextCursor);
        setHasAfter(true);
        return;
      }
      cursor = delta.nextCursor;
    }
  };

  const cancelRefresh = () => {
    inFlight()?.controller.abort();
    setInFlight(undefined);
  };

  const canFetchNewest = () => initial() === "ready" && !loadingBefore() && !isLoadingAfter() && !hasAfter();

  const fetchNewest = async () => {
    const generation = loadGeneration;
    // A manual refresh can land after the running request read its page.
    const previous = inFlight();
    if (previous) await previous.promise.catch(() => {});
    const older = loadingBefore();
    if (older) await older;
    if (!isCurrentGeneration(generation) || !canFetchNewest()) return;
    const running = inFlight();
    if (running) return running.promise;

    const newest = items().at(-1);
    if (newest === undefined) return;
    const cursor = options.autoRefetch?.getCursor(newest);
    if (!cursor || !viewportEl) return;
    const controller = new AbortController();
    const promise = appendNewest(viewportEl, cursor, controller.signal).catch(error => {
      if (!controller.signal.aborted) throw error;
    });
    setInFlight({ promise, controller });
    try {
      await promise;
    } finally {
      if (!controller.signal.aborted) {
        setInFlight(undefined);
        // IntersectionObserver won't repeat a crossing ignored during the refresh.
        disconnectObservers();
        connectObservers();
      }
    }
    // A reconnect dropped this request, so the caller still needs an answer.
    if (controller.signal.aborted && isCurrentGeneration(generation)) await fetchNewest();
  };

  const reload = async () => {
    const generation = ++loadGeneration;
    disconnectObservers();
    cancelRefresh();
    setInitial("loading");
    setLoadingBefore(undefined);
    setIsLoadingAfter(false);
    setError(null);
    setItems([]);
    setHasBefore(false);
    setHasAfter(false);
    setBeforeCursor(null);
    setAfterCursor(null);

    try {
      const page = await options.loadInitial();
      if (!isCurrentGeneration(generation)) return;
      setItems(page.items);
      setHasBefore(page.hasBefore);
      setHasAfter(page.hasAfter);
      setBeforeCursor(page.beforeCursor);
      setAfterCursor(page.afterCursor);
    } catch (e) {
      if (!isCurrentGeneration(generation)) return;
      setError(String(e));
    } finally {
      if (isCurrentGeneration(generation)) setInitial("positioning");
    }

    // Once the initial page is painted, wire the prefetch sentinels and let the
    // consumer settle the viewport (scroll to a focused message or the edge).
    afterPaint(() => {
      if (!isCurrentGeneration(generation)) return;
      connectObservers();
      options.onInitialLoad?.(scroller);
      updateIsAtEnd();
      setInitial("ready");
    });
  };

  createEffect(on(options.key, reload));
  if (options.autoRefetch) {
    const change = useTimelineChanges();
    const [pending, setPending] = createSignal<"change" | "retry" | null>(null);
    let nextRefresh = 0;
    let opened = false;

    // Catch up on an existing connection when switching conversations or finishing pagination.
    createEffect(on([change, options.key, hasAfter], ([event], previous) => {
      if (event === "open" && !previous?.[0]) {
        if (opened) cancelRefresh();
        nextRefresh = 0;
      }
      opened ||= event !== null;
      setPending(event ? "change" : null);
    }));

    createEffect(() => {
      if (!pending() || !canFetchNewest() || inFlight()) return;
      const generation = loadGeneration;
      const timer = window.setTimeout(() => {
        setPending(null);
        nextRefresh = performance.now() + CHANGE_REFRESH_INTERVAL_MS;
        fetchNewest().catch(() => {
          if (isCurrentGeneration(generation) && change() && !pending()) setPending("retry");
        });
      }, pending() === "retry" ? CHANGE_RETRY_DELAY_MS : nextRefresh - performance.now());
      onCleanup(() => clearTimeout(timer));
    });
  }
  onCleanup(() => {
    loadGeneration++;
    cancelRefresh();
    disconnectObservers();
    viewportEl?.removeEventListener("scroll", onViewportScroll);
  });

  const scrollToEnd = (behavior: ScrollBehavior = "instant") => {
    viewportEl?.scrollTo({ top: bottomOffset(viewportEl), behavior });
  };
  const scrollToStart = (behavior: ScrollBehavior = "instant") => {
    viewportEl?.scrollTo({ top: topOffset(viewportEl), behavior });
  };
  const findMessageElement = (id: string | number): HTMLElement | null => {
    const targetId = messageElementId(id);
    if (viewportEl) {
      if (viewportEl.id === targetId) return viewportEl;
      for (const el of viewportEl.querySelectorAll<HTMLElement>("[id]")) {
        if (el.id === targetId) return el;
      }
      return null;
    }
    if (typeof document === "undefined") return null;
    return document.getElementById(targetId);
  };
  const scrollToMessage = (
    id: string | number,
    behavior: ScrollBehavior = "instant",
    block: ScrollLogicalPosition = "center"
  ): boolean => {
    const el = findMessageElement(id);
    if (!el) return false;
    el.scrollIntoView({ behavior, block });
    return true;
  };

  const scroller: MessageScroller<T> = {
    items,
    isLoading: () => initial() === "loading",
    isLoadingBefore: () => !!loadingBefore(),
    isLoadingAfter,
    hasBefore,
    hasAfter,
    isAtEnd,
    error,
    viewportRef: (el) => {
      viewportEl = el;
      el.addEventListener("scroll", onViewportScroll, { passive: true });
    },
    topSentinelRef: (el) => {
      topSentinelEl = el;
    },
    bottomSentinelRef: (el) => {
      bottomSentinelEl = el;
    },
    scrollToEnd,
    scrollToStart,
    scrollToMessage,
    fetchNewest,
  };

  return scroller;
}
