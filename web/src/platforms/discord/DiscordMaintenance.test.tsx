// @vitest-environment-options {"url":"https://example.com/sync/discord"}
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { SyncSourceInfo } from "../../lib/api";
import DiscordMaintenance from "./DiscordMaintenance";

const source: SyncSourceInfo = {
  name: "discord", description: "Discord", enabled: true, configured: true, interval: null,
  effectiveInterval: "30m", effectiveIntervalMs: 1800000, defaultInterval: "30m", secrets: [], settingsSchema: [],
  settings: { guilds: { "22": { name: "Board Games" }, "23": { name: "Disabled", sync: "off" }, "24": { name: "Art" } } },
};
const joinedAccess = { joined: true, channels: [
  { id: "33", name: "general", thread: false },
  { id: "34", name: "Game night", thread: true },
] };
const stats = { candidates: 4, messages: 3, channels: 1, saved: 2, changed: 0, denied: 0, unavailable: 0, invalid: 0, raced: 0 };

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

test("Maintenance shows loading only until the first status arrives", async () => {
  const [enabled, setEnabled] = createSignal(false);
  const initial = Promise.withResolvers<Response>();
  const refresh = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockReturnValueOnce(initial.promise).mockReturnValueOnce(refresh.promise);
  vi.stubGlobal("fetch", fetch);
  const [visible, setVisible] = createSignal(true);
  const view = render(() => <DiscordMaintenance source={{ ...source, enabled: enabled() }} visible={visible()} onProgress={() => {}} />);
  expect(view.getByText(/Enable Discord sync/)).toBeVisible();
  expect(view.queryByText("Loading servers…")).toBeNull();
  setEnabled(true);
  expect(view.getByRole("status")).toHaveTextContent("Loading servers…");
  initial.resolve(Response.json({ bot: "store" }));
  expect(await view.findByLabelText("Server")).toBeEnabled();
  expect(view.queryByText("Loading servers…")).toBeNull();

  setVisible(false);
  setVisible(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(view.getByLabelText("Server")).toBeVisible();
  expect(view.queryByText("Loading servers…")).toBeNull();
  refresh.resolve(Response.json({ bot: "store" }));
  await waitFor(() => expect(view.getByLabelText("Server")).toBeEnabled());
});

test("background progress clears on worker restart and the notice survives reopening Maintenance", async () => {
  vi.useFakeTimers();
  const [visible, setVisible] = createSignal(true);
  const progress = vi.fn();
  let saved: number | undefined = 1;
  const fetch = vi.fn(async (_path, options) => Response.json(JSON.parse(options.body).action === "access"
    ? { access: joinedAccess } : {
    bot: "store",
    run: saved === undefined ? undefined : {
      id: "trial", guild: "22", channel: "33", state: "running", stats: { ...stats, saved },
    },
  }));
  vi.stubGlobal("fetch", fetch);
  const view = render(() => <DiscordMaintenance source={source} visible={visible()} onProgress={progress} />);
  await vi.advanceTimersByTimeAsync(0);
  expect(progress).toHaveBeenLastCalledWith("25%");
  setVisible(false);
  saved = 3;
  await vi.advanceTimersByTimeAsync(3000);
  expect(progress).toHaveBeenLastCalledWith("75%");
  saved = undefined;
  await vi.advanceTimersByTimeAsync(3000);
  expect(progress).toHaveBeenLastCalledWith(undefined);
  setVisible(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(view.getByText(/Worker restarted/)).toBeVisible();
  fireEvent.change(view.getByLabelText("Server"), { target: { value: "22" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(view.getByText("Bot is in this server")).toBeVisible();
  expect(view.queryByText(/Worker restarted/)).toBeNull();
});

test("HTTPS discovers a running backfill on Overview and stops polling on unmount", async () => {
  vi.useFakeTimers();
  const progress = vi.fn();
  const fetch = vi.fn(async () => Response.json({ bot: "store", run: { state: "running", stats } }));
  vi.stubGlobal("fetch", fetch);
  const view = render(() => <DiscordMaintenance source={source} visible={false} onProgress={progress} />);
  await vi.advanceTimersByTimeAsync(0);
  expect(progress).toHaveBeenLastCalledWith("50%");
  view.unmount();
  expect(progress).toHaveBeenLastCalledWith(undefined);
  await vi.advanceTimersByTimeAsync(3000);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("a blank ID never broadens scope, and the only request carrying the token is Save", async () => {
  let joined = false;
  const calls: [string, Record<string, string>][] = [];
  vi.stubGlobal("fetch", async (path: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    calls.push([path, body]);
    if (body.action === "access") return Response.json({ access: joined ? joinedAccess : { joined: false, applicationId: "77" } });
    if (body.action === "preview") return Response.json({ preview: { id: "trial", stats } });
    if (body.action === "start") return Response.json({ run: { id: "trial", guild: "22", channel: "33", stats, state: "running" } });
    if (body.action === "stop") return Response.json({ run: { id: "trial", guild: "22", channel: "33", stats, state: "stopped" } });
    return Response.json({ bot: null });
  });
  const progress = vi.fn();
  const view = render(() => <DiscordMaintenance source={source} visible onProgress={progress} />);
  await waitFor(() => expect(calls[0]?.[1]).toEqual({ action: "status" }));
  expect(view.queryByText("Disabled")).toBeNull();
  expect(view.queryByLabelText("Server")).toBeNull();
  fireEvent.click(await view.findByText("Set bot token"));
  fireEvent.input(view.getByLabelText("Bot token"), { target: { value: "synthetic" } });
  fireEvent.click(view.getByText("Save bot token"));
  await view.findByText("Remove");
  expect(calls.at(-1)).toEqual(["/api/secrets/DISCORD_BOT_TOKEN", { value: "synthetic", origin: null }]);
  fireEvent.change(view.getByLabelText("Server"), { target: { value: "22" } });
  const link = await view.findByRole("link", { name: /Add bot to server/ });
  expect(calls.at(-1)?.[1]).toEqual({ action: "access", guild: "22" });
  const url = new URL(link.getAttribute("href")!);
  expect(url.origin + url.pathname).toBe("https://discord.com/oauth2/authorize");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: "77", scope: "bot", permissions: "66560", guild_id: "22", disable_guild_select: "true", integration_type: "0",
  });
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
  expect(view.queryByText("Preview")).toBeNull();
  joined = true;
  fireEvent.click(view.getByText("Check again"));
  await view.findByText("Bot is in this server");
  expect(view.queryByRole("link")).toBeNull();
  expect(view.getByText("Preview")).toBeDisabled();
  fireEvent.input(view.getByRole("combobox", { name: "Channel or thread" }), { target: { value: "33" } });
  fireEvent.click(view.getByText("Preview"));
  expect(await view.findByText("Backfill 4 lists")).toBeEnabled();
  expect(calls.at(-1)?.[1]).toEqual({ action: "preview", guild: "22", channel: "33" });
  expect(JSON.stringify(calls.slice(2))).not.toContain("synthetic");
  fireEvent.click(view.getByText("Backfill 4 lists"));
  const stop = await view.findByText("Stop");
  expect(progress).toHaveBeenLastCalledWith("50%");
  fireEvent.click(stop);
  await view.findByText(/Stopped/);
  expect(progress).toHaveBeenLastCalledWith(undefined);
  expect(calls.slice(-2).map(c => c[1])).toEqual([{ action: "start", id: "trial" }, { action: "stop", id: "trial" }]);
  fireEvent.click(view.getByLabelText("All channels and threads"));
  await waitFor(() => expect(view.getByText("Preview")).toBeEnabled());
  fireEvent.click(view.getByText("Preview"));
  await view.findByText("Backfill 4 lists");
  expect(calls.at(-1)?.[1]).toEqual({ action: "preview", guild: "22", channel: "all" });
  fireEvent.click(view.getByLabelText("All channels and threads"));
  expect(view.queryByText("Backfill 4 lists")).toBeNull();
  expect(view.getByText("Preview")).toBeDisabled();
});

test("changing server or replacing the token clears the previous access and preview", async () => {
  vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
    if (options.method === "DELETE") return Response.json({ source: null });
    const cmd = JSON.parse(String(options.body));
    if (cmd.action === "access") return cmd.guild === "22" ? Response.json({ access: joinedAccess })
      : Response.json({ error: "Discord rejected the bot token." }, { status: 409 });
    if (cmd.action === "preview") return Response.json({ preview: { id: "trial", stats } });
    return Response.json({ bot: "store" });
  });
  const view = render(() => <DiscordMaintenance source={source} visible onProgress={() => {}} />);
  const server = await view.findByLabelText("Server");
  fireEvent.change(server, { target: { value: "22" } });
  fireEvent.click(await view.findByLabelText("All channels and threads"));
  fireEvent.click(view.getByText("Preview"));
  await view.findByText("Backfill 4 lists");
  fireEvent.change(server, { target: { value: "24" } });
  expect(await view.findByRole("alert")).toHaveTextContent("Discord rejected the bot token.");
  expect(view.queryByText("Backfill 4 lists")).toBeNull();
  expect(view.queryByText("Bot is in this server")).toBeNull();
  expect(view.queryByRole("link")).toBeNull();
  fireEvent.change(server, { target: { value: "22" } });
  expect(await view.findByLabelText("All channels and threads")).not.toBeChecked();
  fireEvent.click(view.getByText("Replace"));
  fireEvent.input(view.getByLabelText("Bot token"), { target: { value: "other" } });
  fireEvent.click(view.getByText("Save bot token"));
  await view.findByText("Remove");
  expect(server).toHaveValue("");
  expect(view.queryByText("Bot is in this server")).toBeNull();
  fireEvent.click(view.getByText("Remove"));
  await view.findByText("Set bot token");
  expect(view.queryByLabelText("Server")).toBeNull();
});

test("returning to the form after a token replacement in another tab clears the old invite and preview", async () => {
  let botRevision = "first";
  const [visible, setVisible] = createSignal(true);
  vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
    const cmd = JSON.parse(String(options.body));
    if (cmd.action === "access") return Response.json({
      botRevision, access: botRevision === "first" ? { joined: false, applicationId: "77" } : joinedAccess,
    });
    if (cmd.action === "preview") return Response.json({ botRevision, preview: { id: "trial", stats } });
    return Response.json({ bot: "store", botRevision });
  });
  const view = render(() => <DiscordMaintenance source={source} visible={visible()} onProgress={() => {}} />);
  fireEvent.change(await view.findByLabelText("Server"), { target: { value: "22" } });
  await view.findByRole("link", { name: /Add bot/ });
  botRevision = "second";
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => expect(view.getByLabelText("Server")).toHaveValue(""));
  expect(view.queryByRole("link")).toBeNull();
  fireEvent.change(view.getByLabelText("Server"), { target: { value: "22" } });
  fireEvent.click(await view.findByLabelText("All channels and threads"));
  fireEvent.click(view.getByText("Preview"));
  await view.findByText("Backfill 4 lists");
  setVisible(false);
  botRevision = "third";
  setVisible(true);
  await waitFor(() => expect(view.getByLabelText("Server")).toHaveValue(""));
  expect(view.queryByText("Backfill 4 lists")).toBeNull();
});

test("revealing Maintenance during a save cannot restore stale status", async () => {
  const [visible, setVisible] = createSignal(true);
  const saving = Promise.withResolvers<Response>();
  const fetch = vi.fn(async (_path, options) =>
    options.method === "DELETE" ? saving.promise : Response.json({ bot: "store" }));
  vi.stubGlobal("fetch", fetch);
  const view = render(() => <DiscordMaintenance source={source} visible={visible()} onProgress={() => {}} />);
  fireEvent.click(await view.findByText("Remove"));
  setVisible(false);
  setVisible(true);
  saving.resolve(Response.json({ source: null }));
  await view.findByText("Set bot token");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(view.queryByLabelText("Server")).toBeNull();
});

test("a failed run clears the access confirmation until rechecked", async () => {
  vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
    const cmd = JSON.parse(String(options.body));
    if (cmd.action === "access") return Response.json({ access: joinedAccess });
    if (cmd.action === "preview") return Response.json({ preview: { id: "trial", stats } });
    if (cmd.action === "start") return Response.json({ run: {
      id: "trial", guild: "22", channel: "all", stats, state: "failed", failure: "Discord rejected the bot token.",
    } });
    return Response.json({ bot: "store" });
  });
  const view = render(() => <DiscordMaintenance source={source} visible onProgress={() => {}} />);
  fireEvent.change(await view.findByLabelText("Server"), { target: { value: "22" } });
  fireEvent.click(await view.findByLabelText("All channels and threads"));
  fireEvent.click(view.getByText("Preview"));
  fireEvent.click(await view.findByText("Backfill 4 lists"));
  await view.findByText("Discord rejected the bot token.");
  expect(view.queryByText("Bot is in this server")).toBeNull();
  expect(view.queryByText("Preview")).toBeNull();
  expect(view.getByText("Check again")).toBeEnabled();
});

test("searching selects a synced thread by ID and editing clears the approved preview", async () => {
  const calls: unknown[] = [];
  vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
    const cmd = JSON.parse(String(options.body));
    calls.push(cmd);
    if (cmd.action === "access") return Response.json({ access: cmd.guild === "22" ? joinedAccess : { joined: true, channels: [] } });
    if (cmd.action === "preview") return Response.json({ preview: { id: "trial", stats } });
    return Response.json({ bot: "store" });
  });
  const view = render(() => <DiscordMaintenance source={source} visible onProgress={() => {}} />);
  const server = await view.findByLabelText("Server");
  fireEvent.change(server, { target: { value: "22" } });
  const input = await view.findByRole("combobox", { name: "Channel or thread" });
  fireEvent.input(input, { target: { value: "NIGHT" } });
  expect(await screen.findByRole("option", { name: /Game night/ })).toBeVisible();
  expect(screen.queryByText("#general")).toBeNull();
  expect(view.getByText("Preview")).toBeDisabled();
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input).toHaveValue("Game night");
  fireEvent.click(view.getByText("Preview"));
  await view.findByText("Backfill 4 lists");
  expect(calls).toEqual([{ action: "status" }, { action: "access", guild: "22" }, { action: "preview", guild: "22", channel: "34" }]);
  fireEvent.input(input, { target: { value: "unknown" } });
  expect(input).toHaveValue("unknown");
  fireEvent.click(view.getByLabelText("All channels and threads"));
  fireEvent.click(view.getByLabelText("All channels and threads"));
  expect(view.getByRole("combobox", { name: "Channel or thread" })).toHaveValue("");
  expect(view.queryByText("Backfill 4 lists")).toBeNull();
  expect(view.getByText("Preview")).toBeDisabled();
  fireEvent.change(server, { target: { value: "24" } });
  await view.findByText("No synced channels or threads on this server.");
  expect(view.queryByText("Preview")).toBeNull();
  expect(view.queryByRole("combobox", { name: "Channel or thread" })).toBeNull();
});

test("identically named threads stay distinguishable and a partial ID never enables preview", async () => {
  const channels = ["133", "134"].map(id => ({ id, name: "Weekly game", thread: true }));
  vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
    const cmd = JSON.parse(String(options.body));
    return Response.json(cmd.action === "access" ? { access: { joined: true, channels } } : { bot: "store" });
  });
  const view = render(() => <DiscordMaintenance source={source} visible onProgress={() => {}} />);
  fireEvent.change(await view.findByLabelText("Server"), { target: { value: "22" } });
  const input = await view.findByRole("combobox", { name: "Channel or thread" });
  fireEvent.input(input, { target: { value: "13" } });
  expect(await screen.findByText("Weekly game · 133")).toBeVisible();
  expect(screen.getByText("Weekly game · 134")).toBeVisible();
  expect(view.getByText("Preview")).toBeDisabled();
  fireEvent.input(input, { target: { value: "134" } });
  expect(input).toHaveValue("Weekly game · 134");
  expect(view.getByText("Preview")).toBeEnabled();
});

test("reopening shows every choice and Escape on the closed picker clears the preview", async () => {
  vi.stubGlobal("fetch", async (_path: string, options: RequestInit) => {
    const cmd = JSON.parse(String(options.body));
    if (cmd.action === "access") return Response.json({ access: joinedAccess });
    if (cmd.action === "preview") return Response.json({ preview: { id: "trial", stats } });
    return Response.json({ bot: "store" });
  });
  const view = render(() => <DiscordMaintenance source={source} visible onProgress={() => {}} />);
  fireEvent.change(await view.findByLabelText("Server"), { target: { value: "22" } });
  const input = await view.findByRole("combobox", { name: "Channel or thread" });
  fireEvent.input(input, { target: { value: "33" } });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(input).toHaveValue("#general");
  fireEvent.click(view.getByText("Preview"));
  await view.findByText("Backfill 4 lists");
  fireEvent.click(input);
  expect(await screen.findByRole("option", { name: "Game night" })).toBeVisible();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(view.getByText("Backfill 4 lists")).toBeEnabled();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(input).toHaveValue("");
  expect(view.getByText("Preview")).toBeDisabled();
  expect(view.queryByText("Backfill 4 lists")).toBeNull();
});
