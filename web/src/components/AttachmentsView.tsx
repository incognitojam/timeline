import LoadError from "../ui/LoadError";
import { DEFAULT_HIDDEN_SOURCES } from "@shared/sources";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { AttachmentListItem } from "../lib/api";
import { createKeyedRecords } from "../lib/createKeyedRecords";
import { useAttachments, useAttachmentsStats } from "../lib/queries";
import { ATTACHMENTS_PAGE_SIZE } from "../lib/query-params";
import { buildEventUrl, ROUTES } from "../lib/routes";
import SegmentedControl from "../ui/SegmentedControl";
import { A } from "@solidjs/router";
import { IconChevronRight } from "../ui/icons";
import AttachmentDetailModal from "./AttachmentDetailModal";
import InfiniteScrollSentinel from "./media/InfiniteScrollSentinel";
import { type MediaThumbItem, MediaTile } from "./media/MediaThumbnail";
import { formatMonthKey, groupByMonth } from "./media/mediaGrouping";
import SourceFilterButton from "./timeline/SourceFilterButton";

type MimeFilter = "all" | "image" | "video" | "audio";
type DescribedFilter = "all" | "described" | "undescribed";

const MIME_OPTIONS = [
  { value: "all", label: "All" },
  { value: "image", label: "Images" },
  { value: "video", label: "Videos" },
  { value: "audio", label: "Audio" },
] as const satisfies readonly { value: MimeFilter; label: string }[];

const DESCRIBED_OPTIONS = [
  { value: "all", label: "All" },
  { value: "described", label: "Described" },
  { value: "undescribed", label: "Undescribed" },
] as const satisfies readonly { value: DescribedFilter; label: string }[];

function toMediaItem(attachment: AttachmentListItem): MediaThumbItem {
  return {
    thumbhash: attachment.thumbhash,
    mimeType: attachment.mimeType,
    filename: attachment.filename,
    durationMs: attachment.durationMs,
    description: attachment.description,
  };
}

export default function AttachmentsView() {
  const [mimeFilter, setMimeFilter] = createSignal<MimeFilter>("all");
  const [describedFilter, setDescribedFilter] = createSignal<DescribedFilter>("all");
  const [hiddenSources, setHiddenSources] = createSignal<ReadonlySet<string>>(
    // Gallery-local: hiding a source here is not sticky in the day timeline's preference.
    new Set(DEFAULT_HIDDEN_SOURCES),
  );
  const [selectedAttachment, setSelectedAttachment] = createSignal<AttachmentListItem | null>(null);

  const toggleHiddenSource = (source: string) => {
    const next = new Set(hiddenSources());
    if (next.has(source)) next.delete(source);
    else next.add(source);
    setHiddenSources(next);
  };

  // Sorted so toggling sources in different orders produces the same query key.
  const excludeSources = createMemo(() => [...hiddenSources()].sort());

  // Plain activation, by mouse or keyboard, opens the in-app detail modal;
  // modifier and middle clicks follow the tile's href to the event page.
  const openDetail = (event: MouseEvent, attachment: AttachmentListItem) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    setSelectedAttachment(attachment);
  };

  const statsQuery = useAttachmentsStats();
  const stats = () =>
    statsQuery.isPending || statsQuery.isLoadingError ? null : statsQuery.data;

  const attachmentsQuery = useAttachments(() => {
    const mime = mimeFilter();
    const described = describedFilter();
    return {
      limit: ATTACHMENTS_PAGE_SIZE,
      mime: mime === "all" ? undefined : mime,
      excludeSources: excludeSources(),
      described: described === "all" ? undefined : described === "described",
    };
  });

  const attachments = createMemo(() => {
    if (attachmentsQuery.isPending || attachmentsQuery.isLoadingError) return [];
    return attachmentsQuery.data?.pages.flatMap((page) => page.attachments) ?? [];
  });

  const observerVersion = () =>
    `${mimeFilter()}\0${describedFilter()}\0${excludeSources().join(",")}\0${attachmentsQuery.dataUpdatedAt}`;

  const monthGroupRecords = createKeyedRecords(
    () => Array.from(groupByMonth(attachments()), ([month, items]) => ({ month, items })),
    (group) => group.month,
  );

  return (
    <div class="h-full overflow-auto">
      <div class="max-w-6xl mx-auto px-4 py-6">
        <div class="mb-6 flex items-center justify-between gap-2">
          <h1 class="font-display text-2xl font-medium">Attachments</h1>
          <A href={ROUTES.INDEXING} class="inline-flex items-center gap-1 text-sm text-primary hover:underline">
            Indexing <IconChevronRight class="size-4" aria-hidden />
          </A>
        </div>

        {/* Filters */}
        <div class="mb-6 flex flex-wrap items-center gap-3">
          <SegmentedControl
            label="Media type"
            options={MIME_OPTIONS}
            value={mimeFilter()}
            onChange={setMimeFilter}
          />
          <SegmentedControl
            label="Description status"
            options={DESCRIBED_OPTIONS}
            value={describedFilter()}
            onChange={setDescribedFilter}
          />
          <SourceFilterButton
            bySource={stats()?.bySource}
            hiddenSources={hiddenSources()}
            onToggleSource={toggleHiddenSource}
            onClearSources={() => setHiddenSources(new Set<string>())}
            emptyMessage={statsQuery.isLoadingError ? "Sources unavailable." : "No sources with attachments yet."}
            align="left"
            compact
          />
          <Show when={statsQuery.isLoadingError}>
            <LoadError what="sources" class="text-sm" onRetry={() => statsQuery.refetch()} />
          </Show>
        </div>

        {/* Loading state */}
        <Show when={attachmentsQuery.isPending}>
          <div class="grid grid-cols-3 gap-1 sm:grid-cols-4 md:grid-cols-6">
            <For each={Array.from({ length: 12 })}>
              {() => <div class="aspect-square rounded-sm bg-accent animate-pulse" />}
            </For>
          </div>
        </Show>

        {/* Error state */}
        <Show when={attachmentsQuery.isError}>
          <div class="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-400">
            Failed to load attachments.
          </div>
        </Show>

        {/* Empty state */}
        <Show when={attachmentsQuery.isSuccess && attachments().length === 0}>
          <div class="rounded-lg bg-card p-6 text-center text-sm text-muted-foreground">
            No attachments match these filters.
          </div>
        </Show>

        {/* Gallery grouped by month */}
        <Show when={attachments().length > 0}>
          <For each={monthGroupRecords()}>
            {(record) => {
              const group = record.value;
              return (
                <div class="mb-4">
                  <h2 class="sticky top-0 z-10 -mx-4 bg-background px-4 py-1.5 text-xs font-medium text-muted-foreground">
                    {formatMonthKey(group().month)}
                  </h2>
                  <div class="grid grid-cols-3 gap-1 sm:grid-cols-4 md:grid-cols-6">
                    <For each={group().items}>
                      {(attachment) => (
                        <MediaTile
                          item={toMediaItem(attachment)}
                          src={`/api/media/${attachment.storagePath}`}
                          href={buildEventUrl(attachment.eventId)}
                          onSelect={(event) => openDetail(event, attachment)}
                        />
                      )}
                    </For>
                  </div>
                </div>
              );
            }}
          </For>
        </Show>

        {/* Infinite scroll sentinel */}
        <InfiniteScrollSentinel
          version={observerVersion()}
          hasNextPage={attachmentsQuery.hasNextPage}
          isFetchingNextPage={attachmentsQuery.isFetchingNextPage}
          onLoadMore={() => void attachmentsQuery.fetchNextPage()}
        />

        {/* Loading more indicator */}
        <Show when={attachmentsQuery.isFetchingNextPage}>
          <div class="flex justify-center py-3">
            <div class="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          </div>
        </Show>
      </div>

      <AttachmentDetailModal
        attachment={selectedAttachment()}
        onClose={() => setSelectedAttachment(null)}
      />
    </div>
  );
}
