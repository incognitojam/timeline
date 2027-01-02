import * as Dialog from "@kobalte/core/dialog";
import * as Popover from "@kobalte/core/popover";
import { createSignal, Show } from "solid-js";
import type { Attachment } from "../../lib/api";
import { formatFileSize } from "../../lib/format";
import {
  IconChevronLeft, IconClose, IconCopy, IconDownload, IconInfo, IconMoreHoriz,
  IconOpenInNew, IconShare, IconZoomIn, IconZoomOut,
} from "../../ui/icons";

async function fetchFile(file: Attachment, src: string) {
  const response = await fetch(src);
  if (!response.ok) throw new Error("Couldn’t read attachment");
  const blob = await response.blob();
  return new File([blob], file.filename || "Attachment", { type: file.mime_type || blob.type });
}

async function png(file: Attachment, src: string): Promise<Blob> {
  if (file.mime_type === "image/png") return fetchFile(file, src);
  const image = new Image();
  image.src = src;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas unavailable");
  context.drawImage(image, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob(blob =>
    blob ? resolve(blob) : reject(new Error("Couldn’t convert image"))));
}

function fileSize(file: Attachment) {
  const dimensions = file.width && file.height ? `${file.width} × ${file.height}` : "";
  const size = file.file_size == null ? "" : formatFileSize(file.file_size);
  return dimensions && size ? `${dimensions} (${size})` : dimensions || size;
}

export default function MediaActions(props: {
  file: Attachment;
  src: string;
  zoomed: boolean;
  toggleZoom: () => void;
}) {
  let toolbar: HTMLDivElement | undefined;
  const [details, setDetails] = createSignal(false);
  const [feedback, setFeedback] = createSignal("");
  const image = () => props.file.mime_type?.startsWith("image/");
  const canCopy = () => image() && typeof navigator.clipboard?.write === "function" && typeof ClipboardItem !== "undefined"
    && (ClipboardItem.supports?.("image/png") ?? true);
  const canShare = () => typeof navigator.share === "function" && navigator.canShare?.({
    files: [new File([], props.file.filename || "Attachment", { type: props.file.mime_type ?? "" })],
  });

  async function copy() {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png(props.file, props.src) })]);
      setFeedback("Copied image");
    } catch {
      setFeedback("Couldn’t copy image");
    }
  }

  async function share() {
    try {
      const file = await fetchFile(props.file, props.src);
      await navigator.share({ files: [file] });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) setFeedback("Couldn’t share file");
    }
  }

  return (
    <div class="flex items-center gap-2 shrink-0 pointer-events-auto">
      <div ref={toolbar} class="viewer-panel flex">
        <Show when={image()}>
          <button class="viewer-action max-md:hidden" type="button" aria-label={props.zoomed ? "Zoom out" : "Zoom in"} onClick={props.toggleZoom}>
            <Show when={props.zoomed} fallback={<IconZoomIn aria-hidden />}><IconZoomOut aria-hidden /></Show>
          </button>
        </Show>
        <a class="viewer-action" aria-label="Download" href={props.src} download={props.file.filename || ""}>
          <IconDownload aria-hidden />
        </a>
        <a class="viewer-action max-md:hidden" aria-label="Open in new tab" href={props.src} target="_blank" rel="noopener noreferrer">
          <IconOpenInNew aria-hidden />
        </a>
        <Popover.Root placement="bottom-end" gutter={8} onOpenChange={() => { setDetails(false); setFeedback(""); }}>
          <Popover.Trigger class="viewer-action" aria-label="More"><IconMoreHoriz aria-hidden /></Popover.Trigger>
          <Popover.Portal mount={toolbar}>
            {/* Catch outside gestures here so dismissing the menu is the only action. */}
            <div class="fixed inset-0 touch-none" />
            <Popover.Content class="viewer-panel z-10 p-1 w-48 text-sm outline-none max-md:max-h-[calc(100dvh-6rem)] max-md:overflow-auto" aria-label="Media actions"
              onEscapeKeyDown={event => event.stopPropagation()}
              onKeyDown={event => { if (event.key.startsWith("Arrow")) event.stopPropagation(); }}>
              <Show when={canCopy()}>
                <button type="button" class="viewer-option" onClick={copy}><IconCopy aria-hidden />Copy image</button>
              </Show>
              <Show when={canShare()}>
                <button type="button" class="viewer-option" onClick={share}><IconShare aria-hidden />Share</button>
              </Show>
              <a class="viewer-option md:hidden" href={props.src} target="_blank" rel="noopener noreferrer">
                <IconOpenInNew aria-hidden />Open in new tab
              </a>
              <button type="button" class="viewer-option" aria-expanded={details()} onClick={() => setDetails(value => !value)}>
                <IconInfo aria-hidden />Details<IconChevronLeft class="ml-auto max-md:-rotate-90" aria-hidden />
              </button>
              <Show when={details()}>
                <dl class="md:absolute md:right-full md:mr-2 md:top-0 md:w-64 md:shadow-lg md:rounded-lg md:border md:border-white/10 bg-inherit p-3 select-text wrap-anywhere text-sm">
                  <dt class="text-xs text-white/60 mb-1">Filename</dt>
                  <dd>{props.file.filename || "Attachment"}</dd>
                  <Show when={fileSize(props.file)}>
                    {size => <><dt class="text-xs text-white/60 mt-3 mb-1">Size</dt><dd>{size()}</dd></>}
                  </Show>
                </dl>
              </Show>
              <Show when={feedback()}><div class="p-2 text-xs text-white/75" role="status">{feedback()}</div></Show>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      </div>
      <Dialog.CloseButton class="viewer-action viewer-panel" aria-label="Close"><IconClose aria-hidden /></Dialog.CloseButton>
    </div>
  );
}
