import { fireEvent, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import {
  formatDiscordTimestamp,
  formatDiscordTimestampTooltip,
} from "./timestamps";
import { DiscordContent } from "./DiscordContent";
import { DiscordEmoji } from "./DiscordEmoji";

describe("DiscordContent", () => {
  it.each([
    ["hi <:smile:111>", "111", ":smile:"],
    ["<a:wave:222>", "222", ":wave:"],
  ])("renders custom emoji in %s using the emoji endpoint", (content, id, name) => {
    const { container } = render(() => (
      <DiscordContent content={content} rawData={null} />
    ));
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute("src", `/api/discord/emoji/${id}`);
    expect(img).toHaveAttribute("alt", name);
    expect(img).toHaveAttribute("title", name);
  });

  it("renders mentions and channels alongside emoji without losing other tokens", () => {
    const raw = JSON.stringify({
      mentions: [{ id: "1", name: "Alice" }],
      mention_channels: [{ id: "2", name: "general" }],
    });
    const { container, getByText } = render(() => (
      <DiscordContent content="<@1> in <#2> with <:tada:333>" rawData={raw} />
    ));
    expect(getByText("@Alice")).toBeInTheDocument();
    expect(getByText("#general")).toBeInTheDocument();
    expect(container.querySelector("img")).toHaveAttribute("src", "/api/discord/emoji/333");
  });

  it("renders a timestamp token as a <time> element with a machine-readable value", () => {
    const { container } = render(() => (
      <DiscordContent content="court on <t:1686682800:F>" rawData={null} />
    ));
    const time = container.querySelector("time");
    expect(time).not.toBeNull();
    expect(time).toHaveAttribute("datetime", "2023-06-13T19:00:00.000Z");
    expect(time?.textContent).toBe(formatDiscordTimestamp(1686682800, "F"));
    expect(time).toHaveAttribute("title", formatDiscordTimestampTooltip(1686682800));
  });
});

describe("DiscordContent spoilers", () => {
  const spoilers = (view: ReturnType<typeof render>) =>
    view.queryAllByRole("button", { name: "Reveal spoiler" });

  it("hides each spoiler until it is clicked, without its bars", () => {
    const view = render(() => (
      <DiscordContent content="the ||butler|| did it, not the ||cook||" rawData={null} />
    ));

    expect(view.container).toHaveTextContent("the butler did it, not the cook");
    expect(view.getByText("butler")).toHaveClass("invisible");
    expect(view.getByText("cook")).toHaveClass("invisible");

    fireEvent.click(spoilers(view)[0]);

    expect(view.getByText("butler")).not.toHaveClass("invisible");
    expect(view.getByText("cook")).toHaveClass("invisible");
    expect(spoilers(view)).toHaveLength(1);
  });

  it("reveals a focused spoiler with Enter, and with Space on release", () => {
    const view = render(() => <DiscordContent content="||one|| ||two||" rawData={null} />);
    const [one, two] = spoilers(view);
    expect(one).toHaveAttribute("tabindex", "0");

    fireEvent.keyDown(one, { key: "Tab" });
    fireEvent.keyUp(one, { key: "Tab" });
    expect(view.getByText("one")).toHaveClass("invisible");

    fireEvent.keyDown(one, { key: "Enter" });
    expect(view.getByText("one")).not.toHaveClass("invisible");
    expect(view.getByText("two")).toHaveClass("invisible");

    // Every press of a held key is cancelled, so it doesn't scroll the conversation.
    expect(fireEvent.keyDown(two, { key: " " })).toBe(false);
    expect(fireEvent.keyDown(two, { key: " ", repeat: true })).toBe(false);
    expect(view.getByText("two")).toHaveClass("invisible");
    fireEvent.keyUp(two, { key: " " });
    expect(view.getByText("two")).not.toHaveClass("invisible");
    expect(spoilers(view)).toHaveLength(0);
  });

  it("keeps the click that reveals a spoiler from the message around it", () => {
    const onClick = vi.fn();
    const view = render(() => (
      <div onClick={onClick}><DiscordContent content="||secret||" rawData={null} /></div>
    ));

    fireEvent.click(spoilers(view)[0]);
    expect(onClick).not.toHaveBeenCalled();

    fireEvent.click(view.getByText("secret"));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("renders mentions, emoji, timestamps and line breaks inside a spoiler", () => {
    const raw = JSON.stringify({ mentions: [{ id: "1", name: "Alice" }] });
    const view = render(() => (
      <DiscordContent content={"||<@1> <:tada:333>\n<t:1686682800:F>||"} rawData={raw} />
    ));
    fireEvent.click(spoilers(view)[0]);

    expect(view.getByText("@Alice")).toBeInTheDocument();
    expect(view.getByRole("img", { name: ":tada:" })).toBeInTheDocument();
    expect(view.container.querySelector("time")).not.toBeNull();
    expect(view.container.textContent).toContain("\n");
  });

  it("stays revealed when the message updates without changing its text", () => {
    const [message, setMessage] = createSignal({ content: "||secret||", raw: "{}" });
    const view = render(() => <DiscordContent content={message().content} rawData={message().raw} />);
    fireEvent.click(spoilers(view)[0]);

    setMessage({ content: "||secret||", raw: '{"reactions":[]}' });
    expect(view.getByText("secret")).not.toHaveClass("invisible");

    setMessage({ content: "||another secret||", raw: "{}" });
    expect(view.getByText("another secret")).toHaveClass("invisible");
  });
});

describe("DiscordEmoji", () => {
  it("falls back to :name: text when the image fails to load", () => {
    const { container, queryByText } = render(() => (
      <DiscordEmoji id="404" name="ghost" size="inline" />
    ));
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(queryByText(":ghost:")).toBeNull();
    fireEvent.error(img!);
    expect(container.querySelector("img")).toBeNull();
    expect(queryByText(":ghost:")).toBeInTheDocument();
  });
});
