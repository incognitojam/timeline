import * as Dialog from "@kobalte/core/dialog";
import { createContext, createEffect, createMemo, createSignal, For, type JSX, on, onCleanup, onMount, Show, useContext } from "solid-js";
import type { Attachment, ConversationMediaAttachment } from "../../lib/api";
import type { ConversationEvent } from "../../lib/conversation-pages";
import { getAvatarUrl, getDisplayName, getSenderIdentifier } from "../../lib/identities";
import { getThumbhashUrl } from "../../lib/thumbhash";
import { IconChevronLeft, IconChevronRight, IconImage, IconPlayArrow } from "../../ui/icons";
import Avatar from "../Avatar";
import MediaActions from "./MediaActions";
import { createMediaGestures } from "./mediaGestures";

type ViewerEvent = Pick<ConversationEvent, "id" | "attachments" | "timestamp" | "people">;
type Item = Attachment & { timestamp: ConversationEvent["timestamp"]; sender: string | null };
type Open = (event: MouseEvent, attachment: Attachment, gallery?: ConversationMediaAttachment[]) => void;
const Viewer = createContext<Open>();

export function mediaUrl(attachment: Attachment) {
  if (!attachment.storage_path) throw new Error("Missing stored media path");
  return `/api/media/${attachment.storage_path.split("/").map(encodeURIComponent).join("/")}`;
}

export function useMediaViewer() {
  return useContext(Viewer);
}

interface Selection {
  items: Item[];
  gallery: boolean;
  opener: HTMLElement;
  url: string;
  marker: number;
}

// One listener for the app, including the timeline where several panes can
// own a viewer and none of them are necessarily restored after a reload.
let liveMarker: number | undefined;

export function watchMediaHistory() {
  const skipAbandoned = () => {
    const marker = history.state?.mediaViewer;
    if (marker == null || marker === liveMarker) return;
    const navigation = window.navigation;
    const index = navigation?.currentEntry?.index;
    if (index === undefined || index < 1) return;
    // Never guess where Back would go. Only traverse to the exact entry
    // from which we opened the viewer, still at the same URL.
    const previous = navigation.entries()[index - 1];
    if (previous && previous.key === history.state.mediaParent && previous.url === location.href) history.back();
  };
  onMount(skipAbandoned);
  window.addEventListener("popstate", skipAbandoned);
  onCleanup(() => window.removeEventListener("popstate", skipAbandoned));
}

export function MediaViewer(props: { events: ViewerEvent[]; children: JSX.Element }) {
  const [selection, setSelection] = createSignal<Selection>();
  const [index, setIndex] = createSignal(0);
  let last: Selection | undefined;
  let closing = false;

  const open: Open = (event, attachment, gallery) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!(event.currentTarget instanceof HTMLElement)) return;

    // The scroller reconciles rows in place. Copy the loaded files once so a
    // refresh can't change the current image, its metadata or the order.
    const messages = new Map(props.events.map(row => [row.id, row]));
    const files: (Attachment & { timestamp?: string })[] = gallery ?? props.events.flatMap(row => row.attachments ?? []);
    const items = files
      .filter(file => file.status === "stored" && file.storage_path && /^(image|video)\//.test(file.mime_type ?? ""))
      .map(file => {
        const row = messages.get(file.event_id);
        const timestamp = row?.timestamp ?? file.timestamp ?? null;
        return { ...file, timestamp, sender: row ? getSenderIdentifier(row) : null };
      });
    const initial = items.findIndex(file => file.id === attachment.id);
    if (initial < 0) return;
    event.preventDefault();
    const marker = performance.now();
    last = { items, gallery: !!gallery, opener: event.currentTarget, url: location.href, marker };
    history.pushState({ ...history.state, mediaViewer: marker, mediaParent: window.navigation?.currentEntry?.key }, "");
    liveMarker = marker;
    setIndex(initial);
    setSelection(last);
  };

  // One same-URL entry for the whole session. Keep the snapshot in memory
  // for Forward, without putting any file or message data in history.
  const forget = () => {
    if (liveMarker === last?.marker) liveMarker = undefined;
    last = undefined;
  };
  const traverse = (event: PopStateEvent) => {
    if (!last) return;
    if (location.href !== last.url) forget();
    setSelection(last && event.state?.mediaViewer === last.marker ? last : undefined);
    closing = false;
  };
  window.addEventListener("popstate", traverse);
  onCleanup(() => {
    window.removeEventListener("popstate", traverse);
    forget();
  });

  const move = (step: number) => {
    const session = selection();
    const next = index() + step;
    if (session && next >= 0 && next < session.items.length) setIndex(next);
  };
  const close = () => {
    if (closing || !selection()) return;
    closing = true;
    history.back();
  };

  return (
    <>
      <Viewer.Provider value={open}>{props.children}</Viewer.Provider>
      <Show when={selection()} keyed>
        {(session) => <ViewerDialog session={session} index={index()} move={move} close={close} />}
      </Show>
    </>
  );
}

function ViewerDialog(props: { session: Selection; index: number; move: (step: number) => void; close: () => void }) {
  const count = props.session.items.length;
  const item = () => props.session.items[props.index];
  const filename = () => item().filename || "Attachment";
  const timestamp = () => {
    const time = item().timestamp;
    return time && new Date(time).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  };
  const gestures = createMemo(on(item, () => createMediaGestures(props.move, props.close)));
  const messageId = createMemo(() => item().event_id);
  const siblings = createMemo(() => props.session.gallery ? [] :
    props.session.items.filter(file => file.event_id === messageId()));
  let content: HTMLDivElement | undefined;
  createEffect(on([item, () => gestures().zoomed()], () => {
    // Switching to video or zooming can remove the focused control.
    if (content && !content.contains(document.activeElement)) content.focus({ preventScroll: true });
  }, { defer: true }));

  let strip: HTMLDivElement | undefined;
  createEffect(() => {
    const current = item();
    if (gestures().zoomed() || !strip || strip.scrollWidth <= strip.clientWidth) return;
    strip.children[siblings().indexOf(current)]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  const keyDown = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLVideoElement || event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    props.move(event.key === "ArrowLeft" ? -1 : 1);
  };

  return (
    <Dialog.Root open onOpenChange={open => !open && props.close()}>
      <Dialog.Portal>
        <Dialog.Overlay class="fixed inset-0 z-50 bg-black/88 bg-linear-to-b from-black/70 to-transparent to-[96px]" />
        <Dialog.Content
          class="fixed top-[env(safe-area-inset-top)] bottom-[env(safe-area-inset-bottom)] left-[env(safe-area-inset-left)] right-[env(safe-area-inset-right)] z-50 text-white outline-none select-none [color-scheme:dark]"
          ref={content}
          onOpenAutoFocus={event => {
            event.preventDefault();
            content?.focus({ preventScroll: true });
          }}
          onKeyDown={keyDown}
          onEscapeKeyDown={event => event.stopPropagation()}
          onCloseAutoFocus={event => {
            if (!event.defaultPrevented && props.session.opener.isConnected) {
              event.preventDefault();
              props.session.opener.focus({ preventScroll: true });
            }
          }}
        >
          <Dialog.Title class="sr-only" aria-live="polite">{filename()}</Dialog.Title>
          <Show when={count > 1}>
            <span class="sr-only" role="status">{props.index + 1} / {count}</span>
          </Show>
          <Show when={item()} keyed>
            {file => <MediaStage file={file} gestures={gestures()} />}
          </Show>
          <div class="relative z-10 pointer-events-none flex items-start justify-between gap-2 px-3 md:px-4 pt-3">
            <div class="flex items-center min-w-0 gap-2.5 mt-1 md:mt-0" classList={{ invisible: gestures().zoomed() }}>
              <Show when={item().sender}>
                {id => <span aria-hidden="true"><Avatar url={getAvatarUrl(id())} name={getDisplayName(id())} class="md:size-7!" /></span>}
              </Show>
              <div class="min-w-0 text-shadow-sm">
                <Show when={item().sender}>
                  {id => <div class="text-sm font-medium truncate">{getDisplayName(id())}</div>}
                </Show>
                <Dialog.Description class="text-white/65 text-xs truncate">{timestamp()}</Dialog.Description>
              </div>
            </div>
            <MediaActions file={item()} src={mediaUrl(item())} zoomed={gestures().zoomed()} toggleZoom={() => gestures().toggleZoom()} />
          </div>
          <Show when={count > 1 && !gestures().zoomed()}>
            <button type="button" aria-label="Previous" aria-disabled={props.index === 0} onClick={() => props.move(-1)}
              class="viewer-action viewer-panel viewer-step left-3">
              <IconChevronLeft aria-hidden />
            </button>
            <button type="button" aria-label="Next" aria-disabled={props.index === count - 1} onClick={() => props.move(1)}
              class="viewer-action viewer-panel viewer-step right-3">
              <IconChevronRight aria-hidden />
            </button>
          </Show>
          <Show when={siblings().length > 1 && !gestures().zoomed()}>
            <div class="absolute inset-x-3 bottom-3 flex justify-center pointer-events-none">
              <div ref={strip} class="flex gap-px rounded-lg overflow-x-auto pointer-events-auto [scrollbar-width:none]" role="group" aria-label="Message attachments">
                <For each={siblings()}>{file => (
                  <button type="button" class="relative grid place-items-center shrink-0 size-11 md:size-8 bg-white/10 brightness-50 hover:brightness-90 aria-current:brightness-100 focus-visible:outline-offset-[-2px]"
                    aria-label={file.filename || "Attachment"} title={file.filename || "Attachment"}
                    aria-current={file === item()} onClick={() => props.move(props.session.items.indexOf(file) - props.index)}>
                    <Show when={file.mime_type?.startsWith("image/")} fallback={
                      <>
                        <Show when={getThumbhashUrl(file)}>{url => <img src={url()} alt="" class="absolute size-full object-cover" />}</Show>
                        <IconPlayArrow class="relative size-5" aria-hidden />
                      </>
                    }>
                      <img src={mediaUrl(file)} alt="" class="size-full object-cover" />
                    </Show>
                  </button>
                )}</For>
              </div>
            </div>
          </Show>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function MediaStage(props: { file: Item; gestures: ReturnType<typeof createMediaGestures> }) {
  const [state, setState] = createSignal<"loading" | "ready" | "failed">("loading");
  const src = () => mediaUrl(props.file);
  const alt = () => props.file.description || props.file.filename || "Attachment";
  const video = () => props.file.mime_type?.startsWith("video/");
  const fit = "max-h-[calc(100%-8rem)] md:max-h-[calc(100%-7rem)] md:max-w-[calc(100%-7rem)] object-contain";

  return (
    <div class="absolute inset-0 flex items-center justify-center overflow-hidden touch-none" {...props.gestures.handlers}>
      <Show when={state() === "loading" && getThumbhashUrl(props.file)}>
        {url => <img src={url()} alt="" class={`absolute size-full pointer-events-none ${fit}`} />}
      </Show>
      <Show when={state() !== "failed"} fallback={
        <div role="alert" class="flex flex-col items-center gap-2 text-sm text-white/75 pointer-events-none">
          <IconImage class="size-8" aria-hidden />
          Couldn’t load this {video() ? "video" : "image"}.
        </div>
      }>
        <Show when={!video()} fallback={
          <video src={src()} aria-label={alt()} controls preload="metadata" class={fit}
            onLoadedMetadata={() => setState("ready")} onError={() => setState("failed")} />
        }>
          <img ref={props.gestures.image} src={src()} alt={alt()} draggable={false}
            class={fit} style={props.gestures.style()}
            onLoad={() => setState("ready")} onError={() => setState("failed")} />
        </Show>
      </Show>
    </div>
  );
}
