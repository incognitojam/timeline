import { expect, test } from "bun:test";
import { gmailText } from "./text";

const part = (mimeType: string, value: string) => ({
  mimeType, body: { data: Buffer.from(value).toString("base64url") },
});

test("receipts retain visible table text without HTML, preheader padding, links or remote images", () => {
  const html = part("text/html", `<head><title>Ignore me</title><style>style</style></head>
    <body><div style="display: none">Tracking</div><p hidden>Hidden</p>
    <script>alert(1)</script><img src="https://example.com/pixel">
    <div>&nbsp;&zwnj;&nbsp; </div><p>Order &amp; delivery</p>
    <table><tr><td><a href="https://example.com/token">Filter</a></td><td>&pound;10</td></tr>
    <tr><td>Total</td><td>£12</td></tr></table></body>`);
  expect(gmailText(html)).toEqual({ text: "Order & delivery\n\nFilter £10\n\nTotal £12", truncated: false });
});

test("uses one supported alternative and never reads an attachment as a fallback", () => {
  const text = part("text/plain", "Order\r\n\u200b\u200c\u00a0  2 × filters\n\n> original reply");
  const html = part("text/html", "<p>Alternate</p>");
  const alternative = { mimeType: "multipart/alternative", parts: [html, text] };
  const file = { ...text, filename: "order.txt" };
  const mixed = (first: unknown) => ({ mimeType: "multipart/mixed", parts: [first, file, text] });
  expect(gmailText(mixed(alternative))?.text).toBe("Order\n2 × filters\n\n> original reply");
  expect(gmailText({ ...alternative, parts: [html, part("text/plain", " ")] })?.text).toBe("Alternate");
  expect(gmailText(mixed({ ...text, headers: [{ name: "Content-Disposition", value: "Attachment" }] }))).toBeNull();
  expect(gmailText(mixed(file))).toBeNull();
  expect(gmailText({ ...text, filename: "", headers: [
    { name: "Content-Type", value: "text/plain; name*0=order; name*1=.txt" },
  ] })).toBeNull();
  expect(gmailText(mixed({ mimeType: "message/rfc822", parts: [text] }))).toBeNull();
  expect(gmailText({ mimeType: "text/plain", body: { attachmentId: "external" } })).toBeNull();
  expect(gmailText({ mimeType: "text/plain", body: { data: "!!!" } })).toBeNull();
});

test("a long message marks the visible cut without splitting a character", () => {
  const prefix = "x".repeat(7999);
  expect(gmailText(part("text/plain", prefix + "🎉 extra"))).toEqual({ text: prefix, truncated: true });
});

test("related mail respects the root, preserves invoice rows and ignores unnamed attachments", () => {
  const root = { ...part("text/html", "<pre>Filter £10\nTotal £12</pre>"),
    headers: [{ name: "Content-ID", value: "<root>" }] };
  const related = { mimeType: "multipart/related", parts: [part("text/plain", "private file"), root],
    headers: [{ name: "Content-Type", value: 'multipart/related; start="<root>"' }] };
  expect(gmailText(related)?.text).toBe("Filter £10\nTotal £12");
  expect(gmailText({ ...related, parts: related.parts.slice(0, 1) })).toBeNull();
  for (const parameter of ['start (comment) = "<root>"', "start*=utf-8''%3Croot%3E", 'start="<root>"; start="<other>"']) {
    expect(gmailText({ ...related, headers: [{ name: "Content-Type", value: "multipart/related; " + parameter }] })).toBeNull();
  }
  expect(gmailText({ ...part("text/plain", "file"), headers: [
    { name: "Content-Disposition", value: "(file) attachment; creation-date=now" },
  ] })).toBeNull();
  expect(gmailText({ mimeType: "multipart/alternative", parts: [root, part("Text/Plain", "Plain")] })?.text).toBe("Plain");
});

test("chooses the preferred receipt over a placeholder and flags mixed content without joining files", () => {
  const receipt = { mimeType: "multipart/alternative", parts: [
    part("text/plain", "Your email client cannot display HTML."),
    part("text/html", "Filter<br>Valve<br>Total: £20"),
  ] };
  const mixed = { mimeType: "multipart/mixed", parts: [
    receipt, { ...part("text/plain", "private"), filename: "invoice.txt" }, part("text/plain", "Further details"),
  ] };
  expect(gmailText(receipt)).toEqual({ text: "Filter\nValve\nTotal: £20", truncated: false });
  expect(gmailText(mixed)).toEqual({ text: "Filter\nValve\nTotal: £20", truncated: true });
});

test("handles both UTF-8 and legacy bytes under a legacy header", () => {
  const headers = [{ name: "Content-Type", value: "text/plain; charset=iso-8859-1" }];
  for (const encoding of ["utf8", "latin1"] as const) {
    const data = Buffer.from("Total £12, café", encoding).toString("base64url");
    expect(gmailText({ mimeType: "text/plain", headers, body: { data } })?.text).toBe("Total £12, café");
  }
});

test("respects multi-byte and stateful encodings whose bytes happen to be valid UTF-8", () => {
  const headers = [{ name: "Content-Type", value: "text/plain; charset=utf-16le" }];
  const data = Buffer.from("50元", "utf16le").toString("base64url");
  expect(gmailText({ mimeType: "text/plain", headers, body: { data } })?.text).toBe("50元");
  headers[0].value = "text/plain; charset=iso-2022-jp";
  const japanese = Buffer.from("1b244224221b2842", "hex").toString("base64url");
  expect(gmailText({ mimeType: "text/plain", headers, body: { data: japanese } })?.text).toBe("あ");
});

test("strips invisible padding and stops parsing deeply nested HTML", () => {
  expect(gmailText(part("text/plain", "A\u034f\u3164\ufe0f\u{e0100}B"))?.text).toBe("AB");
  expect(gmailText(part("text/html", "Intro" + "<div>".repeat(100000) + "Hidden"))).toBeNull();
  expect(gmailText(part("text/html", "Intro" + "<div>".repeat(128) + "<br>Total"))).toBeNull();
});

test("follow updates strip Gmail quote containers and trailing replies but preserve interleaved text", () => {
  const html = part("text/html", '<div>Saturday</div><div class="gmail_quote"><blockquote>Old email</blockquote></div><img src="https://example.com/pixel">');
  expect(gmailText(html, true)?.text).toBe("Saturday");
  expect(gmailText(html)?.text).toContain("Old email");
  const interleaved = "On Monday, Lee wrote:\n> Where?\nAt the gate.\n> When?\nNoon.";
  expect(gmailText(part("text/plain", interleaved), true)?.text).toBe(interleaved);
  const file = { ...part("text/plain", "Do not share"), filename: "notes.txt" };
  expect(gmailText({ mimeType: "multipart/mixed", parts: [html, file] }, true)).toEqual({ text: "Saturday", truncated: true });
});

test("a reply starting with On, HTML inline answers and forwards survive quote cleanup", () => {
  expect(gmailText(part("text/plain", "On Friday please.\nOn Monday, Lee wrote:\n\n> When?"), true)?.text).toBe("On Friday please.");
  const reply = (html: string) => gmailText(part("text/html", `See below.<div class="gmail_quote">${html}</div>`), true)?.text;
  const inline = reply("<blockquote>Where?</blockquote>At the gate.<blockquote>When?</blockquote>Noon.");
  expect(inline).toContain("At the gate.");
  expect(inline).toContain("Noon.");
  expect(reply("---------- Forwarded message ---------<blockquote>Meeting details</blockquote>")).toContain("Meeting details");
});
