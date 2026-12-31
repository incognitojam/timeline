import { sourceLabel } from "@shared/sources";
import { type T3Follow, t3ChatUrl } from "@shared/t3-integration";
import { A, useSearchParams } from "@solidjs/router";
import { createQuery, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { t3Follows } from "../lib/api";
import { formatRelativeTime } from "../lib/format";
import { useCodingProjectIcons } from "../lib/queries";
import { buildEventUrl, ROUTES } from "../lib/routes";
import { getSourceColorValue } from "../lib/source-styles";
import { DayProjectIcon } from "../platforms/t3code/T3ProjectIcon";
import { IconChevronLeft, IconFilterList } from "../ui/icons";
import SourceIcon from "./SourceIcon";

function FollowName(props: { row: T3Follow }) {
  const href = () => props.row.eventId ? buildEventUrl(props.row.eventId) + "?panel=t3"
    : props.row.gmailThread ? "https://mail.google.com/mail/#all/" + encodeURIComponent(props.row.gmailThread) : undefined;
  return (
    <div class="flex min-w-0 items-center gap-3">
      <Show when={props.row.source} fallback={<IconFilterList aria-hidden class="size-4 shrink-0 text-muted-foreground" />}>
        {source => <SourceIcon source={source()} class="size-4 shrink-0" style={{ color: getSourceColorValue(source()) }} />}
      </Show>
      <div class="min-w-0 wrap-anywhere">
        <Show when={href()} fallback={<bdi class="font-medium">{props.row.title}</bdi>}>
          {url => <a class="font-medium hover:underline" href={url()}><bdi>{props.row.title}</bdi></a>}
        </Show>
        <div class="text-xs text-muted-foreground">
          {props.row.filter ? "Filter" : props.row.source && sourceLabel(props.row.source)}
          <Show when={props.row.server}>{server => <> · <bdi>{server()}</bdi></>}</Show>
          {props.row.agent && " · Started by an agent"}
        </div>
      </div>
    </div>
  );
}

export default function T3FollowingView() {
  const [params] = useSearchParams();
  const client = useQueryClient();
  const icons = useCodingProjectIcons();
  const projectIcon = (title: string) => {
    const data = icons.isSuccess && icons.data;
    return data && Object.hasOwn(data.icons, title) ? data.icons[title] : undefined;
  };
  const queryKey = ["t3Follows"];
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [stopped, setStopped] = createSignal(false);
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const query = createQuery(() => ({
    queryKey, queryFn: ({ signal }) => t3Follows(signal), retry: false, gcTime: 0,
    refetchOnWindowFocus: !busy(), refetchInterval: busy() ? false : 60_000,
  }));
  const groups = createMemo(() => {
    const byChat = new Map<string, T3Follow[]>();
    for (const row of query.data ?? []) {
      const t = row.target;
      const key = JSON.stringify([t?.environmentId, t?.project.id, t?.chat.id]);
      const group = byChat.get(key);
      if (group) group.push(row);
      else byChat.set(key, [row]);
    }
    return [...byChat.values()];
  });
  let status: HTMLParagraphElement | undefined;
  let highlighted: string | undefined;
  createEffect(() => {
    const id = params.follow;
    if (typeof id !== "string") {
      highlighted = undefined;
      return;
    }
    if (!query.data || highlighted === id) return;
    setNotice("");
    setStopped(false);
    highlighted = id;
    requestAnimationFrame(() => {
      const el = document.getElementById("follow-" + id) ?? status;
      el?.focus({ preventScroll: true });
      el?.scrollIntoView({ block: "center" });
    });
  });
  async function stop(id: string) {
    const ids = groups().flat().map(row => row.id);
    const neighbour = ids[ids.indexOf(id) + 1] ?? ids.at(-2);
    setBusy(true);
    try {
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, await t3Follows(controller.signal, id));
      setNotice("");
      setStopped(true);
      requestAnimationFrame(() => (document.getElementById("follow-" + neighbour) ?? status)?.focus({ preventScroll: true }));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Couldn’t stop following.");
      void query.refetch();
      status?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="h-full overflow-auto">
      <div class="mx-auto max-w-[860px] px-4 pt-4 pb-12 text-sm md:px-6 md:pt-6">
        <A class="inline-flex items-center gap-1 text-primary hover:underline" href={ROUTES.T3_INTEGRATION}>
          <IconChevronLeft class="size-4" aria-hidden /> T3 Code
        </A>
        <h1 class="mt-2 mb-5 font-display text-2xl font-medium">Following in T3 Code</h1>
        <p ref={status} role="status" tabindex="-1" class="mb-4 text-muted-foreground outline-none empty:hidden" classList={{ "sr-only": stopped() && !notice() }}>
          {notice() || (stopped() && "Stopped following.") || (params.follow && query.data && !query.data.some(row => row.id === params.follow) ? "This follow has already stopped." : "")}
        </p>
        <Show when={query.error}>{error => <p role="alert">{error().message} <button class="underline" onClick={() => void query.refetch()}>Try again</button></p>}</Show>
        <Show when={query.data?.length === 0}>
          <div class="border-t border-border px-4 py-16 text-center">
            <h2 class="font-medium">Nothing followed yet</h2>
            <p class="mx-auto mt-2 max-w-sm text-muted-foreground">Open a conversation in <A class="text-primary hover:underline" href={ROUTES.CONVERSATIONS}>Messages</A> and choose Info → T3 Code → Follow, or ask an agent in T3 Code to follow it.</p>
          </div>
        </Show>
        <For each={groups()}>{group => (
          <section class="mb-4 overflow-hidden rounded-lg border border-border bg-card">
            <h2 class="flex items-center gap-3 border-b border-border px-4 py-3 font-medium">
              <Show when={group[0]?.target} fallback="Webhook">{target => <>
                <DayProjectIcon project={target().project.title} icon={projectIcon(target().project.title)} />
                <span class="min-w-0 wrap-anywhere">
                  <span class="font-normal text-muted-foreground"><bdi>{target().project.title}</bdi> / </span>
                  <a class="hover:underline" href={t3ChatUrl(target().environmentId, target().chat.id)} rel="external"><bdi>{target().chat.title}</bdi></a>
                </span>
              </>}</Show>
            </h2>
            <For each={group}>{row => (
              <div id={"follow-" + row.id} tabindex="-1"
                class="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1 border-border px-4 py-3 outline-none not-last:border-b md:grid-cols-[1fr_auto_auto]"
                classList={{ "bg-primary/10 shadow-[inset_3px_0_var(--color-primary)]": params.follow === row.id, "focus-visible:bg-foreground/5": params.follow !== row.id }}>
                <FollowName row={row} />
                <span class="text-xs text-muted-foreground max-md:row-start-2 max-md:pl-7">
                  <Show when={row.lastAccepted} fallback="No updates yet">
                    {time => <time datetime={time()} title={new Date(time()).toLocaleString()}>Updated {formatRelativeTime(time())}</time>}
                  </Show>
                </span>
                <button class="-mr-2 rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50 max-md:col-start-2 max-md:row-span-2 max-md:row-start-1 max-md:min-h-11 max-md:min-w-11"
                  disabled={busy()} aria-label={`Stop following ${row.title} in ${row.target?.chat.title ?? "Webhook"}`} onClick={() => void stop(row.id)}>Stop</button>
                <Show when={row.problem}><p class="col-span-full pl-7 text-xs wrap-anywhere text-destructive">{row.problem}</p></Show>
                <Show when={row.paused}><p class="col-span-full pl-7 text-xs text-amber-700 dark:text-amber-300">Daily limit reached · Paused until tomorrow</p></Show>
              </div>
            )}</For>
          </section>
        )}</For>
      </div>
    </div>
  );
}
