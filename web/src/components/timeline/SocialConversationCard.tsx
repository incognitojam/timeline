import { getDiscordMessageAttachments, getSnapshotMessages, parseRawData } from "@platforms/discord/shared/forward";
import type { EventGroupData } from "@shared/grouping";
import { isRecord } from "@shared/guards";
import { sourceLabel } from "@shared/sources";
import { createMemo, For, Show } from "solid-js";
import { getReactions } from "../../lib/conversation";
import { formatTime } from "../../lib/format";
import { extractIdentifiers, getDisplayName, getResolvedIdentity, getSenderIdentifier } from "../../lib/identities";
import { isWhatsAppGroup } from "../../lib/routes";
import { getSourceColorStyle } from "../../lib/source-styles";
import type { TimelineEvent } from "../../lib/types";
import { IconChevronRight, IconFavorite, IconGraphicEq, IconImage } from "../../ui/icons";
import Avatar from "../Avatar";

type Chat = EventGroupData<TimelineEvent>;

const DISCORD_VOICE_MESSAGE = 1 << 13;

function exportedFiles(value: unknown): number {
  if (!Array.isArray(value)) return 0;
  return value.filter(file => isRecord(file) && typeof file.uri === "string" && file.uri.length > 0).length;
}

function isPhoto(mime: unknown): boolean {
  return typeof mime === "string" && mime.startsWith("image/") && mime !== "image/gif";
}

function counts(events: TimelineEvent[]) {
  let photos = 0;
  let voice = 0;
  let reactions = 0;
  for (const event of events) {
    const raw = parseRawData(event.raw_data);
    if (!isRecord(raw)) continue;
    if (Array.isArray(raw.reactions)) {
      // Instagram exports one record per reaction but has no pane normalizer.
      if (event.source === "instagram") {
        reactions += raw.reactions.filter(isRecord).length;
      } else {
        for (const reaction of getReactions(event) ?? []) reactions += reaction.count;
      }
    }
    if (event.source === "discord") {
      photos += getDiscordMessageAttachments(raw).filter(file => isPhoto(file.content_type)).length;
      for (const message of [raw, ...getSnapshotMessages(raw)]) {
        if (typeof message.flags === "number" && (message.flags & DISCORD_VOICE_MESSAGE)) voice++;
      }
    } else if (event.source === "facebook" || event.source === "instagram") {
      photos += exportedFiles(raw.photos);
      voice += exportedFiles(raw.audio_files);
    } else if (event.source === "google-messages" && Array.isArray(raw.media)) {
      photos += raw.media.filter(part => isRecord(part) && isPhoto(part.mime_type)).length;
    }
  }
  return [
    { count: photos, icon: IconImage, unit: "photo" },
    { count: voice, icon: IconGraphicEq, unit: "voice note" },
    { count: reactions, icon: IconFavorite, unit: "reaction" },
  ].filter(item => item.count > 0);
}

function participantIds(group: Chat) {
  const first = group.events[0];
  const sent = group.source === "google-messages" && group.events.find(event => event.type.endsWith(":sent"));
  const owner = sent ? getSenderIdentifier(sent) : `phone:${first.source_account}`;
  const peer = (id: string) => id !== owner && !getResolvedIdentity(id)?.isSelf;
  const speakers = (group.participants ?? []).filter(peer);
  if (speakers.length) return speakers;

  // For outgoing-only DMs use the peer, never a group's silent roster.
  const raw = parseRawData(first.raw_data);
  const dm = first.type.startsWith("message:dm") || group.source === "linkedin" ||
    ((group.source === "phone" || group.source === "google-messages") && !first.conversation_id?.includes("~")) ||
    (group.source === "google-chat" && isRecord(raw) && typeof raw.dm_with_email === "string") ||
    (group.source === "facebook" && isRecord(raw) && isRecord(raw.conversation) && raw.conversation.thread_type === "Regular");
  if (!dm) return [];
  const people = extractIdentifiers([first]);
  return people.length <= 2 ? people.filter(peer) : [];
}

function faces(group: Chat) {
  const namesOnly = isWhatsAppGroup(group.source, group.events[0].conversation_id ?? "");
  const seen = new Set<string | number>();
  const participants = [];
  for (const id of participantIds(group)) {
    const identity = getResolvedIdentity(id);
    const key = identity?.contactId ?? id;
    if (seen.has(key)) continue;
    if (namesOnly && !identity?.name && !identity?.username && (id.startsWith("phone:") || id.startsWith("whatsapp:lid:"))) continue;
    seen.add(key);
    const url = identity?.avatarUrl;
    // A cached contact can point to an external CDN. Opening a day mustn't contact it.
    const local = url && (url.startsWith("data:image/") ||
      (URL.canParse(url, location.href) && new URL(url, location.href).origin === location.origin));
    participants.push({ name: getDisplayName(id), url: local ? url : null, resolvedName: identity?.name });
    if (participants.length === 3) break;
  }
  return participants;
}

export default function SocialConversationCard(props: { group: Chat; onOpen: () => void }) {
  const totals = createMemo(() => counts(props.group.events));
  const participants = createMemo(() => faces(props.group));
  const time = createMemo(() => formatTime(props.group.timeRange.start));
  const source = () => sourceLabel(props.group.source);
  const label = () => {
    const group = props.group;
    const first = group.events[0];
    // LinkedIn titles can be the first 100 characters of a message.
    if (group.source === "linkedin") return participants().map(person => person.name).join(", ") || "LinkedIn chat";
    if (isWhatsAppGroup(group.source, first.conversation_id ?? "") && group.label === first.conversation_id) return "WhatsApp group";
    if (group.source === "whatsapp" && first.type === "message:dm") return participants()[0]?.resolvedName ?? group.label;
    return group.label;
  };

  return (
    <button
      type="button"
      class="grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 rounded-xl
        bg-foreground/5 px-3 py-2.5 text-left text-xs leading-[18px] text-muted-foreground transition-colors
        hover:bg-foreground/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring
        @lg:gap-x-3 @lg:py-3"
      aria-label={[
        "Open conversation", time(), source(), label(), props.group.summary,
        ...totals().map(item => `${item.count} ${item.unit}${item.count === 1 ? "" : "s"}`),
      ].join(", ")}
      onClick={props.onOpen}
    >
      <time datetime={props.group.timeRange.start ?? undefined} class="row-span-3 min-w-9 self-start whitespace-nowrap font-mono tabular-nums @lg:min-w-[42px]">
        {time()}
      </time>
      <span
        class="truncate font-medium text-[color-mix(in_srgb,var(--source-color)_54%,var(--color-foreground))] dark:text-[color-mix(in_srgb,var(--source-color)_69%,var(--color-foreground))]"
        style={getSourceColorStyle(props.group.source)}
      >
        {source()}
      </span>
      <span aria-hidden="true" class="row-span-2 flex items-center gap-1 @max-lg:translate-y-1.5 @lg:row-span-3 @lg:gap-3">
        <span class="flex -space-x-1.5">
          <For each={participants()}>
            {person => <Avatar name={person.name} url={person.url} class="ring-2 ring-card @max-lg:size-[26px] @max-lg:text-[10px]" />}
          </For>
        </span>
        <IconChevronRight class="size-4 @lg:size-5" />
      </span>
      <span class="truncate text-sm font-semibold leading-5 tracking-[-0.2px] text-foreground @lg:text-[15px]">
        {label()}
      </span>
      <span class="col-span-2 flex flex-wrap items-center gap-x-2 tabular-nums @lg:col-span-1">
        {props.group.summary}
        <Show when={totals().length}>
          <span class="size-[3px] rounded-full bg-current opacity-60" />
          <For each={totals()}>
            {item => (
              <span class="inline-flex items-center gap-1">
                <item.icon class="size-4" aria-hidden="true" />
                {item.count}
              </span>
            )}
          </For>
        </Show>
      </span>
    </button>
  );
}
