import * as Select from "@kobalte/core/select";
import { type JSX, Show } from "solid-js";
import { IconCheck, IconChevronDown } from "../ui/icons";

export default function ProjectPicker<T extends { id: string; title: string }>(props: {
  label: string;
  options: T[];
  value?: T | null;
  optionLabel?: (option: T) => string;
  placeholder?: string;
  compact?: boolean;
  icon?: (option: T) => JSX.Element;
  onChoose: (option: T) => void;
}) {
  const label = (item: T) => props.optionLabel?.(item) ?? item.title;
  return (
    <Select.Root<T> modal
      class={props.compact ? "w-56 min-w-0 max-w-full text-sm max-md:flex-1" : "space-y-1.5"}
      options={props.options} optionValue="id" optionTextValue={label}
      value={props.value} onChange={item => item && props.onChoose(item)}
      disabled={!props.options.length} placeholder={props.placeholder}
      itemComponent={({ item }) => (
        <Select.Item item={item} class="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 max-md:min-h-11 data-[highlighted]:bg-accent">
          {props.icon?.(item.rawValue)}
          <Select.ItemLabel class="min-w-0 flex-1 wrap-anywhere">{label(item.rawValue)}</Select.ItemLabel>
          <Select.ItemIndicator><IconCheck class="size-4" /></Select.ItemIndicator>
        </Select.Item>
      )}
    >
      <Select.Label class={props.compact ? "sr-only" : "block font-medium"}>{props.label}</Select.Label>
      <Select.Trigger class="flex w-full items-center gap-2 rounded-md border border-border bg-background px-3 py-2 text-left focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 max-md:min-h-11">
        <Select.Value<T> class="flex min-w-0 flex-1 items-center gap-2">
          {state => <Show when={state.selectedOption()}>{item => <>
            {props.icon?.(item())}<span class="truncate">{label(item())}</span>
          </>}</Show>}
        </Select.Value>
        <IconChevronDown aria-hidden="true" class="size-4 shrink-0 text-muted-foreground" />
      </Select.Trigger>
      <Select.Portal>
        <Select.Content class="z-50 w-(--kb-popper-anchor-width) rounded-md border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg">
          <Select.Listbox class="max-h-[min(18rem,calc(var(--kb-popper-content-available-height)-12px))] overflow-y-auto overscroll-contain outline-none" />
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}
