export interface ReactionSnapshot {
  reactions: string[];
  reactions_timestamp: number;
}

/** WhatsApp launched in 2009; an earlier time is a timestamp in seconds or garbage. */
const EARLIEST_TIMESTAMP = Date.UTC(2009, 0, 1);

export function validTimestamp(timestamp: unknown): boolean {
  return (
    typeof timestamp === "number" &&
    Number.isSafeInteger(timestamp) &&
    timestamp >= EARLIEST_TIMESTAMP &&
    !Number.isNaN(new Date(timestamp).getTime())
  );
}

export const MAX_RECEIPT_BYTES = 1024 * 1024;
export const EMOJI = new RegExp("^(?:\\p{RGI_Emoji}|\\p{Extended_Pictographic})$", "v");
const TEXT_DEFAULT = new RegExp("[\\p{Emoji}--\\p{Emoji_Presentation}](?!\\p{Emoji_Modifier})", "gv");

function withoutSelector(emoji: string) {
  return emoji.replaceAll("\ufe0f", "");
}

function macEmoji(emoji: string) {
  if (EMOJI.test(emoji)) return true;
  // The Mac can omit selectors anywhere in a joined sequence.
  const bare = withoutSelector(emoji);
  return EMOJI.test(bare) || EMOJI.test(bare.replace(TEXT_DEFAULT, "$&\ufe0f"));
}

function sameReactions(a: string[] | undefined, b: string[]) {
  const counts = (values: string[]) => JSON.stringify(values.map(withoutSelector).sort());
  return a?.length === b.length && counts(a) === counts(b);
}

export interface MacReactions {
  reactions: string[];
  mac_reactions_timestamp: number;
}

type Stored = Partial<MacReactions & ReactionSnapshot>;

// The Mac can report an earlier time than the phone for the same change.
// Keep each source's high-water mark even after the other source takes over.
export function reactionChange(stored: Stored, incoming: MacReactions | ReactionSnapshot | null | undefined): Stored | undefined {
  if (!incoming) return;
  const same = sameReactions(stored.reactions, incoming.reactions);
  if ("mac_reactions_timestamp" in incoming) {
    const previous = stored.mac_reactions_timestamp;
    if (previous === undefined ? same : incoming.mac_reactions_timestamp <= previous) return;
    return same ? { mac_reactions_timestamp: incoming.mac_reactions_timestamp } : incoming;
  }
  if (incoming.reactions_timestamp <= Math.max(stored.reactions_timestamp ?? 0, stored.mac_reactions_timestamp ?? 0)) return;
  return same ? { reactions_timestamp: incoming.reactions_timestamp } : incoming;
}

export function mergedReactions(number: Stored, lid: Stored): Stored {
  const clock = number.mac_reactions_timestamp || lid.mac_reactions_timestamp ? "mac_reactions_timestamp" : "reactions_timestamp";
  const latest = (lid[clock] ?? 0) > (number[clock] ?? 0) ? lid : number;
  return {
    reactions: latest.reactions,
    mac_reactions_timestamp: latest.mac_reactions_timestamp,
    reactions_timestamp: Math.max(lid.reactions_timestamp ?? 0, number.reactions_timestamp ?? 0) || undefined,
  };
}

// Only visit the three known levels of the receipt. Skip unrelated protobuf
// fields without decoding strings or allocating buffers for them.
function* fields(bytes: Uint8Array): Generator<[number, number | Uint8Array | null]> {
  let offset = 0;
  function integer() {
    let n = 0;
    for (let shift = 0; shift < 56; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) break;
      n += (byte & 127) * 2 ** shift;
      if (byte < 128 && Number.isSafeInteger(n)) return n;
    }
    throw new Error("Invalid receipt integer");
  }
  while (offset < bytes.length) {
    const tag = integer();
    if (tag < 8 || tag > 0xffffffff) throw new Error("Invalid receipt tag");
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      yield [field, integer()];
      continue;
    }
    const size = wire === 2 ? integer() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
    if (size < 0 || size > bytes.length - offset) throw new Error("Invalid receipt field");
    yield [field, wire === 2 ? bytes.subarray(offset, offset + size) : null];
    offset += size;
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true });
const RECEIPT_FIELDS: Record<number, Record<number, string>> = {
  1: { 1: "id", 2: "actor", 3: "emoji", 4: "time", 5: "status", 6: "owner", 7: "status" },
  2: { 1: "id", 2: "emoji", 3: "time", 4: "status", 7: "status" },
};

function entry(bytes: Uint8Array, tag: number) {
  const names = RECEIPT_FIELDS[tag];
  if (!names) return null;
  let owner = tag === 2;
  let time = 0;
  let emoji: string | undefined;
  const seen = new Set<number>();
  for (const [field, value] of fields(bytes)) {
    const name = names[field];
    if (seen.has(field) || !name) return null;
    seen.add(field);
    if (name === "id" || name === "actor") {
      if (!(value instanceof Uint8Array) || !value.length) return null;
    } else if (name === "emoji") {
      if (!(value instanceof Uint8Array) || value.length > 128) return null;
      emoji = decoder.decode(value);
      if (!macEmoji(emoji)) return null;
    } else if (typeof value !== "number") return null;
    else if (name === "time") time = value;
    else if (name === "owner") owner = value === 1;
  }
  // Only a complete entry without an emoji is evidence of removal.
  return seen.has(1) && (owner || seen.has(2)) && validTimestamp(time) ? { time, emoji, owner } : null;
}

/** No reaction field is normal on a plain receipt. Null means an unsupported format. */
export function macReactions(blob: unknown): MacReactions | null | undefined {
  if (blob == null) return;
  if (!(blob instanceof Uint8Array) || !blob.length || blob.length > MAX_RECEIPT_BYTES) return null;
  const entries: { time: number; emoji?: string }[] = [];
  let owner: { time: number; emoji?: string } | undefined;
  let count = 0;
  try {
    for (const [field, group] of fields(blob)) {
      if (field !== 7) continue;
      if (!(group instanceof Uint8Array) || !group.length) return null;
      for (const [tag, bytes] of fields(group)) {
        if (!(bytes instanceof Uint8Array) || ++count > 4096) return null;
        // The owner's reaction can appear both among participants (1)
        // and as a receipt for a reaction sent from this Mac (2).
        const reaction = entry(bytes, tag);
        if (!reaction) return null;
        if (!reaction.owner) entries.push(reaction);
        else if (!owner || reaction.time > owner.time) owner = reaction;
      }
    }
  } catch {
    return null;
  }
  if (owner) entries.push(owner);
  if (!entries.length) return;
  entries.sort((a, b) => a.time - b.time);
  return {
    reactions: entries.flatMap(({ emoji }) => emoji ? [emoji] : []),
    mac_reactions_timestamp: Math.max(...entries.map(({ time }) => time)),
  };
}
