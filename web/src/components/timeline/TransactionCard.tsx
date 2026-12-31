import { describeTransaction, monzoText } from "@shared/transaction";
import { createMemo, createSignal, For, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import { storedPhoto } from "../../lib/contact-photos";
import { formatTime } from "../../lib/format";
import { getAvatarUrl, getContactId, getSenderIdentifier, getSenderLabel } from "../../lib/identities";
import { useInboxSources } from "../../lib/queries";
import type { TimelineEvent } from "../../lib/types";
import Avatar from "../Avatar";
import {
  IconArrowDownward, IconChevronDown, IconCommute, IconCreditCard, IconPayments,
  IconReceipt, IconReceiptLong, IconRestaurant, IconShoppingBag, IconShoppingCart, IconSwapHoriz, IconUndo,
} from "../../ui/icons";

const icons = new Map([
  ["Eating out", IconRestaurant], ["Groceries", IconShoppingCart], ["Shopping", IconShoppingBag],
  ["Transport", IconCommute], ["Bills", IconReceiptLong], ["Cash", IconPayments],
  ["Money in", IconArrowDownward], ["Refund", IconUndo], ["Transfer", IconSwapHoriz], ["Card payment", IconCreditCard],
]);

interface Props {
  event: TimelineEvent;
  isHighlighted?: boolean;
  onPersonClick?: (identifier: string, source: string, event: MouseEvent) => void;
}

function BankTransaction(props: Props) {
  const inbox = useInboxSources();
  const name = () => inbox.isPending ? undefined : inbox.data?.sources.find(
    source => source.parser === "bank" && source.sourceAccount === props.event.source_account,
  )?.account;
  return <Row {...props} account={name() ?? undefined} />;
}

export default function TransactionCard(props: Props) {
  return (
    <Show when={props.event.source === "bank" && props.event.source_account} fallback={<Row {...props} />}>
      <BankTransaction {...props} />
    </Show>
  );
}

function Row(props: Props & { account?: string }) {
  const person = createMemo(() => {
    if (props.event.source !== "monzo" || !props.onPersonClick) return null;
    const identifier = getSenderIdentifier(props.event);
    if (typeof identifier !== "string") return null;
    const name = monzoText(getSenderLabel(props.event));
    return name ? { identifier, name, linked: getContactId(identifier) !== null } : null;
  });
  const card = createMemo(() => describeTransaction(props.event, props.account, person()?.linked ? person()?.name : ""));
  const expandable = () => !!person() || card().details.length > 0;
  const [open, setOpen] = createSignal(false);
  const summary = () => (
    <>
      <Show when={!card().dateOnly && props.event.timestamp}>
        <span class="w-12 shrink-0 font-mono pt-0.5 text-xs text-muted-foreground">{formatTime(props.event.timestamp)}</span>
      </Show>
      <span class="min-w-0 flex-1 wrap-anywhere">
        <span class="flex flex-wrap items-start gap-x-2 text-sm font-semibold">
          <span class="min-w-[min(6rem,100%)] flex-1">
            {card().title}
            <Show when={expandable()}>
              <IconChevronDown class="inline-block ml-1 size-4 text-muted-foreground" classList={{ "rotate-180": open() }} />
            </Show>
          </span>
          <span class="ml-auto tabular-nums" classList={{ "text-emerald-700 dark:text-emerald-300": card().direction === "in" }}>
            {card().amount && (card().direction === "in" ? "+" : card().direction === "out" ? "−" : "")}{card().amount}
          </span>
        </span>
        <Show when={card().meta}>{meta =>
          <span class="block mt-0.5 text-xs text-muted-foreground">{meta()}</span>
        }</Show>
      </span>
      <Show when={card().contact ? person() : null}>{contact =>
        <span class="self-center" aria-hidden="true">
          <Avatar name={contact().name} url={storedPhoto(getAvatarUrl(contact().identifier))} class="@max-lg:size-[26px] @max-lg:text-[10px]" />
        </span>
      }</Show>
    </>
  );
  return (
    <div class="relative pl-8 pb-3">
      <div class="absolute left-3 inset-y-0 w-px bg-border timeline-spine" />
      <div class="absolute left-1 top-1 size-5 rounded-full grid place-items-center bg-secondary text-secondary-foreground">
        <Dynamic component={icons.get(card().kind) ?? IconReceipt} class="size-3.5" />
      </div>
      <div class="rounded-lg bg-card" classList={{ "ring-2 ring-ring": props.isHighlighted }}>
        <Show when={expandable()} fallback={<div class="flex gap-2 px-3 py-2.5">{summary()}</div>}>
          <button type="button" aria-expanded={open()}
            class="flex w-full gap-2 px-3 py-2.5 rounded-lg text-left cursor-pointer select-text focus-visible:outline-ring hover:bg-accent/40"
            onClick={e => {
              const selection = window.getSelection();
              if (e.detail && selection && !selection.isCollapsed && selection.containsNode(e.currentTarget, true)) return;
              setOpen(value => !value);
            }}>
            {summary()}
          </button>
          <Show when={open()}>
            <dl class="mx-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 border-t border-border/60 py-3 text-xs">
              <Show when={person()}>{contact => <>
                <dt class="text-muted-foreground">Person</dt>
                <dd class="min-w-0 wrap-anywhere">
                  <button type="button" class="text-left text-primary hover:underline cursor-pointer"
                    onClick={e => props.onPersonClick?.(contact().identifier, props.event.source, e)}>
                    {contact().name}
                  </button>
                </dd>
              </>}</Show>
              <For each={card().details}>{item => <>
                <dt class="text-muted-foreground">{item.label}</dt>
                <dd class="min-w-0 wrap-anywhere">{item.value}</dd>
              </>}</For>
            </dl>
          </Show>
        </Show>
      </div>
    </div>
  );
}
