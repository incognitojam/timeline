import { isUtf8 } from "node:buffer";
import { Parser } from "htmlparser2";
import { z } from "zod";

const part = z.object({
  mimeType: z.string().toLowerCase(),
  filename: z.string().optional(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]),
  body: z.object({ data: z.string().optional(), attachmentId: z.string().optional() }).optional(),
  parts: z.array(z.unknown()).optional(),
});

function htmlText(html: string, reply: boolean) {
  const text: string[] = [];
  let depth = 0;
  let tooDeep = false;
  let skip = 0;
  let pre = 0;
  let quoteDepth = 0;
  let blockDepth = 0;
  let trailingQuote: { start: number; end?: number } | undefined;
  const block = /^(?:br|p|div|li|h[1-6]|tr|table|pre|blockquote|hr|section)$/;
  const parser = new Parser({
    onopentag(tag, attrs) {
      if (++depth > 128) {
        tooDeep = true;
        parser.pause();
        return;
      }
      if (skip || /^(?:head|script|style|template|noscript|svg)$/.test(tag) ||
        "hidden" in attrs || /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attrs.style ?? "")) {
        skip++;
      } else {
        if (reply && !quoteDepth && /(?:^|\s)gmail_quote(?:\s|$)/.test(attrs.class ?? "")) quoteDepth = depth;
        if (quoteDepth && tag === "blockquote" && !trailingQuote) {
          blockDepth = depth;
          trailingQuote = { start: text.length };
        }
        if (tag === "pre") pre++;
        if (block.test(tag)) text.push("\n");
      }
    },
    ontext(value) {
      if (!skip) text.push(pre ? value : value.replace(/\s+/g, " "));
    },
    onclosetag(tag) {
      if (depth === quoteDepth) quoteDepth = 0;
      if (depth === blockDepth && trailingQuote) {
        trailingQuote.end = text.length;
        blockDepth = 0;
      }
      depth--;
      if (skip) {
        skip--;
        return;
      }
      if (tag === "pre") pre--;
      if (tag !== "br" && block.test(tag)) text.push("\n");
      else if (tag === "td" || tag === "th") text.push(" ");
    },
  });
  parser.end(html);
  if (tooDeep) return "";
  // A Gmail quote wrapper may also contain inline answers or a forward.
  // Only drop a single trailing blockquote, never the whole wrapper.
  if (trailingQuote?.end && !text.slice(trailingQuote.end).join("").trim()) {
    const before = text.slice(0, trailingQuote.start).join("").trimEnd();
    if (!/forwarded message/i.test(before)) return before.replace(/(?:^|\n)On [^\n]{1,500} wrote:$/, "");
  }
  return text.join("");
}

function bodyType({ filename, headers }: z.infer<typeof part>) {
  if (filename || headers.some(h => h.name.toLowerCase() === "content-disposition" && !/^\s*inline\s*$/i.test(h.value))) return null;
  const types = headers.filter(h => h.name.toLowerCase() === "content-type");
  const type = types[0]?.value ?? "";
  if (types.length > 1 || /;\s*(?:\([^;]*\)\s*)?name\b/i.test(type)) return null;
  return type;
}

// Use only the message body. Never descend into attached messages, or
// concatenate alternative renderings, signatures or related inline files.
function readPart(input: unknown, reply: boolean, depth = 0): { text: string; truncated: boolean } | null {
  if (depth > 12) return null;
  const parsed = part.safeParse(input);
  if (!parsed.success) return null;
  const { mimeType, parts = [] } = parsed.data;
  const type = bodyType(parsed.data);
  if (type === null) return null;
  if (mimeType === "multipart/alternative") {
    // MIME alternatives are ordered from least to most faithful (RFC 2046 §5.1.4).
    // Many receipts have a placeholder in the plain part.
    for (const choice of parts.reverse()) {
      const body = readPart(choice, reply, depth + 1);
      if (body) return body;
    }
    return null;
  }
  if (mimeType === "multipart/related") return readPart(relatedRoot(parts, type), reply, depth + 1);
  if (mimeType === "multipart/mixed" || mimeType === "multipart/signed") {
    const body = readPart(parts[0], reply, depth + 1);
    if (body && mimeType === "multipart/mixed" && parts.length > 1) body.truncated = true;
    return body;
  }
  const text = decodeText(parsed.data, type, reply);
  if (!text) return null;
  const limit = 8000;
  if (text.length <= limit) return { text, truncated: false };
  // Detach the slice so a pending review doesn't retain the entire message.
  const excerpt = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
  return { text: Buffer.from(excerpt).toString(), truncated: true };
}

function relatedRoot(parts: unknown[], type: string) {
  // The first part is the default only when no other root is specified.
  const starts = type.match(/\bstart\b(?!-info)/gi);
  if (!starts) return parts[0];
  const root = type.match(/;\s*start\s*=\s*"?(<[^";\s<>]+>)"?\s*(?:;|$)/i)?.[1];
  if (starts.length !== 1 || !root) return;
  const roots = parts.filter(child => part.safeParse(child).data?.headers.some(h =>
    h.name.toLowerCase() === "content-id" && h.value.trim() === root));
  if (roots.length === 1) return roots[0];
}

function decodeText({ mimeType, body }: z.infer<typeof part>, type: string, reply: boolean) {
  if (!body?.data || body.attachmentId || (mimeType !== "text/plain" && mimeType !== "text/html")) return "";
  if (body.data.length > 2_000_000 || !/^[\w-]+={0,2}$/.test(body.data)) return "";
  if (body.data.replace(/=+$/, "").length % 4 === 1) return "";
  const charset = type.match(/charset\s*=\s*["']?([^\s;"']+)/i)?.[1] ?? "utf-8";
  let value: string;
  try {
    const bytes = Buffer.from(body.data, "base64url");
    // A legacy header can survive a conversion to UTF-8.
    const encoding = !/^(?:utf-?16|iso-2022-jp)/i.test(charset) && isUtf8(bytes) ? "utf-8" : charset;
    value = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return "";
  }
  return (mimeType === "text/html" ? htmlText(value, reply) : value)
    .replace(/\r\n?/g, "\n").replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "").replace(/[^\S\n]+/g, " ")
    .replace(/[^\P{Cc}\n]/gu, "").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function gmailText(payload: unknown, reply = false) {
  const body = readPart(payload, reply);
  if (reply && body) {
    // Only strip a trailing quoted block. Keep interleaved answers.
    body.text = body.text.replace(/(?:^|\n)On [^\n]{1,500} wrote:\n+(?:>[^\n]*\n+)*>[^\n]*$/, "").trimEnd();
  }
  return body;
}
