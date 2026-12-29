import { type JSX, Show } from "solid-js";
import { formatFileSize } from "../lib/format";
import { getSourceColorValue } from "../lib/source-styles";
import { IconAttachFile, IconChevronLeft, IconCloudUpload } from "../ui/icons";
import SourceIcon from "./SourceIcon";

/** The frame of a file import: a way back, the source's title, and a drop target for the whole screen. */
export default function ImportScreen(props: {
  icon: string;
  title: string;
  subtitle?: string;
  busy: boolean;
  back: () => void;
  onDrop: (files: FileList) => void;
  children: JSX.Element;
}) {
  return (
    <section class="max-w-2xl mx-auto text-sm"
      onDragOver={event => event.preventDefault()}
      onDrop={event => {
        event.preventDefault();
        if (event.dataTransfer) props.onDrop(event.dataTransfer.files);
      }}>
      <button type="button" class="flex items-center gap-1 py-2 mb-3 text-primary hover:underline disabled:opacity-50"
        disabled={props.busy} onClick={props.back}><IconChevronLeft /> Sources</button>
      <div class="flex items-center gap-3 mb-5">
        <SourceIcon source={props.icon} class="size-7 shrink-0" style={{ color: getSourceColorValue(props.icon) }} />
        <div class="min-w-0">
          <h2 class="text-lg font-medium">{props.title}</h2>
          <Show when={props.subtitle}>{subtitle => <p class="text-muted-foreground break-all">{subtitle()}</p>}</Show>
        </div>
      </div>
      {props.children}
    </section>
  );
}

/** A drop area until something is chosen, then one row naming it with a way to change it. */
export function FileChooser(props: {
  chosen: { name: string; size?: number } | undefined;
  prompt: string;
  hint: JSX.Element;
  button: string;
  label: string;
  accept?: string;
  multiple?: boolean;
  disabled: boolean;
  onSelect: (files: FileList) => void;
}) {
  return (
    <label class={props.chosen
      ? "relative flex items-center gap-2 border-b border-border py-3 cursor-pointer focus-within:ring-2 focus-within:ring-ring"
      : "relative block text-center rounded-xl cursor-pointer border border-dashed border-primary/50 bg-primary/5 p-6 hover:bg-primary/10 focus-within:ring-2 focus-within:ring-ring"}>
      <input id="file-upload" type="file" class="sr-only" multiple={props.multiple} aria-label={props.label} accept={props.accept}
        disabled={props.disabled} onChange={event => {
          const input = event.currentTarget;
          if (input.files) props.onSelect(input.files);
          input.value = "";
        }} />
      <Show when={props.chosen} fallback={
        <>
          <IconCloudUpload class="mx-auto size-8 text-primary mb-2" />
          <span class="block text-base font-medium">{props.prompt}</span>
          <span class="block text-muted-foreground my-3">{props.hint}</span>
          <span class="inline-block rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground">{props.button}</span>
        </>
      }>
        {chosen => (
          <>
            <IconAttachFile class="shrink-0 size-5 text-primary" />
            <span class="wrap-anywhere">{chosen().name}</span>
            <Show when={chosen().size}>{size => <span class="shrink-0 text-muted-foreground">{formatFileSize(size())}</span>}</Show>
            <span class="ml-auto shrink-0 text-primary">Change</span>
          </>
        )}
      </Show>
    </label>
  );
}
