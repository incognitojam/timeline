import { describe, expect, it } from "vitest";
import { splitDiscordSpoilers } from "./spoilers";

/** Mark hidden runs with {braces} so expectations read like the message. */
const split = (content: string) =>
  splitDiscordSpoilers(content).map(({ spoiler, text }) => (spoiler ? `{${text}}` : text)).join("");

describe("splitDiscordSpoilers", () => {
  it.each([
    ["plain text", "plain text"],
    ["", ""],
    ["||a||", "{a}"],
    ["x ||a|| y ||b|| z", "x {a} y {b} z"],
    ["||a||||b||", "{a}{b}"],
    ["||one\n\ntwo||", "{one\n\ntwo}"],
    ["|| ||", "{ }"],
    ["||a|b||", "{a|b}"],
    ["||<@1> <:wave:2>||", "{<@1> <:wave:2>}"],
    ["**||a||** ||**b**||", "**{a}** {**b**}"],
    ["> ||a\n> b||", "> {a\n> b}"],
  ])("splits %j", (content, expected) => {
    expect(split(content)).toBe(expected);
  });

  it.each([
    ["unmatched bars", "a || b"],
    ["an unclosed spoiler", "||a"],
    ["single bars", "|a|"],
    ["an empty spoiler", "||||"],
    ["escaped bars", "\\||a||"],
    ["inline code", "`||a||`"],
    ["inline code with longer fences", "``a ` ||b||``"],
    ["inline code with uneven fences", "``||a||`"],
    ["a code block", "```\n||a||\n```"],
    ["a code block with a language", "```ts\nif (a || b || c) {}\n```"],
  ])("leaves %s alone", (_, content) => {
    expect(splitDiscordSpoilers(content)).toEqual([{ spoiler: false, text: content }]);
  });

  it.each([
    ["code before a spoiler", "`x || y` ||a||", "`x || y` {a}"],
    ["code inside a spoiler", "||`a`||", "{`a`}"],
    ["an unclosed backtick", "` ||a||", "` {a}"],
    ["escaped backticks", "\\`||a||\\`", "\\`{a}\\`"],
    ["uneven code before a spoiler", "``a` ||b|| `c`", "``a` {b} `c`"],
    ["a masked link", "[a](https://example.com)||b||", "[a](https://example.com){b}"],
    ["a Discord message link", "https://discord.com/channels/1/2||a||", "https://discord.com/channels/1/2{a}"],
    [
      "a Discord file link",
      "https://cdn.discordapp.com/ephemeral-attachments/1/2/a.png||b||",
      "https://cdn.discordapp.com/ephemeral-attachments/1/2/a.png{b}",
    ],
    ["a tab-indented list continuation", "- ||a\n\tb||", "- {a\n\tb}"],
    ["a multi-line quote", ">>> a\n> ||b\nc||", ">>> a\n> {b\nc}"],
  ])("handles %s", (_, content, expected) => {
    expect(split(content)).toBe(expected);
  });

  // Discord would show some of this, but can't be matched without its whole grammar.
  it.each([
    ["after a spoiler", "||a|| b || c", "{a|| b } c"],
    ["after several spoilers", "||a|| ||b|| c || d", "{a|| ||b|| c } d"],
    ["after an empty spoiler", "|||| a ||b||", "{|| a ||b}"],
    ["before an empty spoiler", "||a|| b ||||", "{a|| b ||}"],
    ["around code", "||a `b || c` d||", "{a `b || c` d}"],
    ["in a URL", "https://example.com/?q=a||b ||c||", "https://example.com/?q=a{b ||c}"],
    ["in a masked link", "[a || b](https://example.com) ||c||", "[a { b](https://example.com) ||c}"],
    ["in bold text", "**a || b** ||c||", "**a { b** ||c}"],
    ["in italics", "*a || b* ||c||", "*a { b* ||c}"],
    ["in underscore italics", "_a || b_ ||c||", "_a { b_ ||c}"],
    ["in nested emphasis", "***a* || *b*** ||c||", "***a* { *b*** ||c}"],
    ["in a quote", "> a || b?\n||c||", "> a { b?\n||c}"],
    ["in a multi-line quote", ">>> - a || b\n- ||c||", ">>> - a { b\n- ||c}"],
    ["in a heading", "# a || b\n||c||", "# a { b\n||c}"],
    ["in a list item", "- a || b\n- ||c||", "- a { b\n- ||c}"],
    ["in a nested list item", "- a\n  - b || c\n  - ||d||", "- a\n  - b { c\n  - ||d}"],
    ["in a quoted list item", "> - a || b\n> - ||c||", "> - a { b\n> - ||c}"],
  ])("hides everything between spare bars %s", (_, content, expected) => {
    expect(split(content)).toBe(expected);
  });

  it("stays fast on a long run of delimiters", () => {
    for (const run of ["`", "|", "\\", "` ", "``` ", "|| ", "`|| ", "||` "]) {
      const content = run.repeat(4000 / run.length);
      const start = performance.now();
      splitDiscordSpoilers(content);
      expect(performance.now() - start).toBeLessThan(500);
    }
  });
});
