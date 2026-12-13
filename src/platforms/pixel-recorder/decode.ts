import type { GoogleWord } from "./shared/transcript";
import { basename } from "node:path";

function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error(`Invalid Pixel recording: ${detail}`);
}

// Read only the unfragmented MP4 boxes Recorder writes. Offsets are relative
// to the enclosing box's payload, except chunk offsets which are absolute.
function boxes(data: Buffer, name: string) {
  const result: Buffer[] = [];
  for (let i = 0; i < data.length; ) {
    const size = data.readUInt32BE(i);
    check(size >= 8 && size <= data.length - i, "bad MP4 box size");
    if (data.toString("ascii", i + 4, i + 8) === name) result.push(data.subarray(i + 8, i + size));
    i += size;
  }
  return result;
}

function box(data: Buffer, name: string) {
  const matches = boxes(data, name);
  check(matches.length === 1 && matches[0], `expected one ${name} box`);
  return matches[0];
}

function* packets(file: Buffer, table: Buffer, media: Buffer[]) {
  const sizes = box(table, "stsz");
  const layout = box(table, "stsc");
  const wide = boxes(table, "co64")[0];
  const offsets = wide ?? box(table, "stco");
  const count = sizes.readUInt32BE(8);
  const chunks = offsets.readUInt32BE(4);
  const entries = layout.readUInt32BE(4);
  const fixed = sizes.readUInt32BE(4);
  check(
    count &&
      entries &&
      layout.readUInt32BE(8) === 1 &&
      layout.length === 8 + entries * 12 &&
      offsets.length === 8 + chunks * (wide ? 8 : 4) &&
      sizes.length === 12 + (fixed ? 0 : count * 4),
    "bad sample table",
  );
  let entry = 0;
  let sample = 0;
  let end = 0;
  for (let chunk = 1; chunk <= chunks; chunk++) {
    if (entry + 1 < entries && layout.readUInt32BE(20 + entry * 12) === chunk) entry++;
    let offset = wide ? Number(wide.readBigUInt64BE(chunk * 8)) : offsets.readUInt32BE(4 + chunk * 4);
    const n = layout.readUInt32BE(12 + entry * 12);
    check(n && sample + n <= count && offset >= end, "bad chunk");
    for (let i = 0; i < n; i++, sample++) {
      const size = fixed || sizes.readUInt32BE(12 + sample * 4);
      end = offset + size;
      check(
        size && media.some((m) => offset >= m.byteOffset - file.byteOffset && end <= m.byteOffset - file.byteOffset + m.length),
        "sample outside media",
      );
      yield file.subarray(offset, end);
      offset = end;
    }
  }
  check(sample === count && entry + 1 === entries, "incomplete sample table");
}

function* fields(data: Buffer) {
  let i = 0;
  function integer() {
    let value = 0;
    for (let shift = 0; shift <= 49; shift += 7) {
      const b = data.readUInt8(i++);
      value += (b & 127) * 2 ** shift;
      if (b < 128 && Number.isSafeInteger(value)) return value;
    }
    throw new Error("Invalid transcript integer");
  }
  while (i < data.length) {
    const tag = integer();
    const wire = tag % 8;
    const id = Math.floor(tag / 8);
    check(id && [0, 1, 2, 5].includes(wire), "invalid transcript field");
    if (!wire) yield { id, value: integer() };
    else {
      const size = wire === 2 ? integer() : wire === 1 ? 8 : 4;
      check(size <= data.length - i, "truncated transcript field");
      if (wire === 2) yield { id, value: data.subarray(i, i + size) };
      i += size;
    }
  }
}

const utf8 = new TextDecoder("utf8", { fatal: true });
export function decode(file: Buffer) {
  const movie = box(file, "moov");
  const header = box(movie, "mvhd");
  const created = (header.readUInt32BE(4) - 2082844800) * 1000;
  check(header[0] === 0 && created > 0, "missing or unsupported creation time");
  const media = boxes(file, "mdat");
  let duration = 0;
  let transcript: Buffer | undefined;
  for (const track of boxes(movie, "trak")) {
    const mdia = box(track, "mdia");
    const table = box(box(mdia, "minf"), "stbl");
    const descriptions = box(table, "stsd").subarray(8);
    if (boxes(descriptions, "mp4a").length) {
      const mdhd = box(mdia, "mdhd");
      check(!duration && mdhd[0] === 0, "unsupported audio track");
      duration = Math.round((header.readUInt32BE(16) * 1000) / header.readUInt32BE(12));
      check(duration > 0 && Number.isFinite(duration), "invalid duration");
      for (const packet of packets(file, table, media)) check(packet.length, "empty audio");
    }
    if (boxes(descriptions, "mett").some((d) => d.toString("ascii", 8).split("\0")[0] === "application/transcription_2")) {
      check(!transcript, "multiple transcripts");
      transcript = table;
    }
  }
  check(duration && transcript, "expected AAC and an embedded Google transcript");
  const words: GoogleWord[] = [];
  for (const packet of packets(file, transcript, media)) {
    check(packet.readUInt32BE() === packet.length - 4, "bad transcript length");
    for (const field of fields(packet.subarray(4))) {
      if (field.id !== 1) continue;
      check(Buffer.isBuffer(field.value), "bad word");
      const word = new Map(Array.from(fields(field.value), (f) => [f.id, f.value]));
      const bytes = word.get(2) ?? word.get(1);
      const start = word.get(3) ?? 0;
      const end = word.get(4);
      check(
        Buffer.isBuffer(bytes) && typeof start === "number" && typeof end === "number" && start <= end && end <= duration + 1000,
        "bad word timing or text",
      );
      const text = utf8.decode(bytes);
      if (text.trim()) words.push({ text, start, end });
    }
  }
  check(words.length, "empty Google transcript");
  return { created, duration, words };
}

export function recordingStart(path: string, created: number, duration: number, timeZone: string) {
  const name = basename(path).replace(/^Copy of /, "").match(/^(?:(\d{1,2}) ([A-Za-z]{3})|([A-Za-z]+)) at (\d\d)[_-](\d\d)\.m4a$/i);
  check(name, "expected a name like 12 Mar at 14_05.m4a or Tuesday at 09_42.m4a");
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "long",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const matchesMinute = (t: number) => {
    const p = Object.fromEntries(format.formatToParts(t).map((part) => [part.type, part.value]));
    const dayMatches = name[3]
      ? p.weekday === name[3]
      : Number(p.day) === Number(name[1]) && p.month?.slice(0, 3).toLowerCase() === name[2]?.toLowerCase();
    return dayMatches && p.hour === name[4] && p.minute === name[5];
  };
  const derived = created - duration;
  const matches = [derived, created].filter(matchesMinute);
  if (!matches.length) {
    // Include exactly two seconds past the boundary by probing the last millisecond of the named minute.
    const nearMinute = (t: number) => matchesMinute(t - 2000 - 1);
    if (nearMinute(derived) && !nearMinute(created)) return derived;
  }
  check(
    matches.length === 1 && matches[0] !== undefined,
    "creation time and duration do not identify a unique start in the filename minute and host time zone",
  );
  return matches[0];
}
