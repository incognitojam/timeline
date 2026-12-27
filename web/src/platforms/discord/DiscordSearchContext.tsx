import { createQuery } from "@tanstack/solid-query";
import type { DiscordContextMessage } from "@platforms/discord/shared/search-context";
import { createMemo, createSignal, For, Show } from "solid-js";
import { fetchDiscordSearchContext } from "../../lib/api";
import { queryKeys } from "../../lib/queries";
import { buildConversationUrl } from "../../lib/routes";
import { viewerTimeZone } from "./timestamps";
import { IconChevronDown, IconReply } from "../../ui/icons";

interface Props {
  eventId: number;
  conversationId: string;
}

const labels = { parent: "In reply to", reply: "Direct replies", nearby: "Nearby" } satisfies Record<DiscordContextMessage["relation"], string>;

function Messages(props: Props) {
  const context = createQuery(() => ({
    queryKey: queryKeys.discordSearchContext(props.eventId),
    queryFn: ({ signal }) => fetchDiscordSearchContext(props.eventId, viewerTimeZone(), signal),
    gcTime: 0,
    retry: false,
    networkMode: "always",
  }));
  const messages = () => context.isFetching || context.isError ? [] : context.data?.messages ?? [];
  return (
    <div class="mt-1 border-t border-border text-xs text-muted-foreground">
      <Show when={context.isFetching}><p class="pt-2" role="status">Loading context…</p></Show>
      <Show when={context.isError}>
        <p class="pt-2" role="alert">Couldn’t load context. <button class="text-primary hover:underline" onClick={() => context.refetch()}>Retry</button></p>
      </Show>
      <Show when={!context.isFetching && !context.isError && messages().length === 0}>
        <p class="pt-2">No surrounding messages found.</p>
      </Show>
      <For each={Object.entries(labels)}>
        {([relation, label]) => {
          const group = createMemo(() => messages().filter(message => message.relation === relation));
          return (
            <Show when={group().length}>
              <p class="mt-3 mb-1 flex items-center gap-1 font-medium">
                <Show when={relation !== "nearby"}><IconReply class="size-4" aria-hidden /></Show>
                {relation === "reply" && group().length === 1 ? "Direct reply" : label}
              </p>
              <div class="border-l-2 pl-2" classList={{ "border-primary/60": relation !== "nearby", "border-border": relation === "nearby" }}>
                <For each={group()}>
                  {message => (
                    <a
                      href={buildConversationUrl("discord", props.conversationId, message.id)}
                      class="group block rounded px-2 py-1.5 hover:bg-accent focus-visible:bg-accent"
                    >
                      <div class="flex flex-wrap items-baseline gap-x-2">
                        <span class="font-medium text-foreground truncate group-hover:underline">{message.author ?? "Unknown sender"}</span>
                        <time datetime={message.timestamp} class="tabular-nums">{new Date(message.timestamp).toLocaleString(undefined, {
                          day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
                        })}</time>
                      </div>
                      <p class="line-clamp-3 wrap-anywhere text-sm text-foreground/85">{message.content?.trim() || "View message"}</p>
                    </a>
                  )}
                </For>
              </div>
            </Show>
          );
        }}
      </For>
    </div>
  );
}

export default function DiscordSearchContext(props: Props) {
  const [open, setOpen] = createSignal(false);
  return (
    <>
      <button type="button" class="mt-1 flex min-h-8 items-center gap-1 text-xs font-medium text-primary hover:underline"
        aria-expanded={open()} onClick={() => setOpen(value => !value)}>
        <IconChevronDown class="size-4" classList={{ "rotate-180": open() }} aria-hidden />
        {open() ? "Hide context" : "Show context"}
      </button>
      <Show when={open()}><Messages eventId={props.eventId} conversationId={props.conversationId} /></Show>
    </>
  );
}
