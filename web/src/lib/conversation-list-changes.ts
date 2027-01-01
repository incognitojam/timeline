import { type QueryFilters, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { fetchAuthStatus, signalAuthRequired } from "./api";
import { queryKeys } from "./queries";
import { createFetchingCount, queryClientDefaultOptions } from "./query-client";

const lists: QueryFilters = {
  predicate: ({ queryKey: [root] }) =>
    root === queryKeys.conversationsRoot()[0] || root === queryKeys.codingAgentConversationsRoot()[0],
};
const active = { ...lists, type: "active" } as const;

export function useConversationListChanges() {
  const client = useQueryClient();
  const fetching = createFetchingCount(active);
  const [dirty, setDirty] = createSignal(false);
  let nextRefresh = 0;
  let stream: EventSource | undefined;
  let timer: number | undefined;
  let opened = false;

  function refresh() {
    setDirty(false);
    nextRefresh = performance.now() + 2000;
    // Make every list stale without reordering them or setting the privacy invalidation, both used by cachedConversationRow.
    for (const query of client.getQueryCache().findAll(lists)) {
      const { dataUpdatedAt } = query.state;
      if (dataUpdatedAt) query.setState({ dataUpdatedAt: dataUpdatedAt - queryClientDefaultOptions.queries.staleTime });
    }
    void client.refetchQueries(active, { cancelRefetch: false });
  }

  createEffect(() => {
    if (fetching()) return;
    const failed = client.getQueryCache().findAll(active).some(query => query.state.status === "error");
    if (!dirty() && !failed) return;
    const pending = window.setTimeout(refresh, dirty() ? nextRefresh - performance.now() : 30_000);
    onCleanup(() => clearTimeout(pending));
  });

  function disconnect() {
    stream?.close();
    stream = undefined;
    clearTimeout(timer);
    setDirty(false);
  }

  function connect() {
    if (document.hidden) return disconnect();
    if (stream) return;
    const source = new EventSource("/api/changes");
    stream = source;

    function retry() {
      disconnect();
      timer = window.setTimeout(connect, 3000);
      // EventSource hides the status, so a lapsed session looks like any other failure.
      fetchAuthStatus().then(auth => {
        if (auth.authEnabled && !auth.authenticated) signalAuthRequired();
      }).catch(() => {});
    }

    // A proxy can leave its downstream connection open after the API exits.
    function resetTimeout() {
      clearTimeout(timer);
      timer = window.setTimeout(retry, 25_000);
    }
    source.onopen = () => {
      if (opened) void client.cancelQueries(active);
      opened = true;
      nextRefresh = 0;
      setDirty(true);
    };
    source.addEventListener("heartbeat", resetTimeout);
    source.onmessage = () => {
      resetTimeout();
      setDirty(true);
    };
    source.onerror = retry;
    resetTimeout();
  }

  onMount(() => {
    connect();
    document.addEventListener("visibilitychange", connect);
  });
  onCleanup(() => {
    document.removeEventListener("visibilitychange", connect);
    disconnect();
  });
}
