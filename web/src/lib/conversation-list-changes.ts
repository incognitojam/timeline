import { type QueryFilters, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createSignal, onCleanup } from "solid-js";
import { queryKeys } from "./queries";
import { createFetchingCount, queryClientDefaultOptions } from "./query-client";
import { CHANGE_REFRESH_INTERVAL_MS, CHANGE_RETRY_DELAY_MS, useTimelineChanges } from "./timeline-changes";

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
  const change = useTimelineChanges();
  let opened = false;

  function refresh() {
    setDirty(false);
    nextRefresh = performance.now() + CHANGE_REFRESH_INTERVAL_MS;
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
    const pending = window.setTimeout(refresh, dirty() ? nextRefresh - performance.now() : CHANGE_RETRY_DELAY_MS);
    onCleanup(() => clearTimeout(pending));
  });

  createEffect(() => {
    const event = change();
    if (event === "open") {
      if (opened) void client.cancelQueries(active);
      opened = true;
      nextRefresh = 0;
    }
    setDirty(event !== null);
  });
}
