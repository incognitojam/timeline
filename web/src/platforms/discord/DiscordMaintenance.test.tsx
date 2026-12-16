import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { afterEach, expect, test, vi } from "vitest";
import type { SyncSourceInfo } from "../../lib/api";
import DiscordMaintenance from "./DiscordMaintenance";

const source: SyncSourceInfo = {
  name: "discord", description: "Discord", enabled: true, configured: true, interval: null,
  effectiveInterval: "30m", effectiveIntervalMs: 1800000, defaultInterval: "30m", secrets: [], settingsSchema: [],
  settings: { guilds: { "22": { name: "Board Games" }, "23": { name: "Disabled", sync: "off" } } },
};
const stats = { candidates: 4, messages: 3, channels: 1, saved: 2, changed: 0, denied: 0, unavailable: 0, invalid: 0, raced: 0 };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test("a blank ID never broadens scope, and the only request carrying the token is Save", async () => {
  const calls: [string, Record<string, string>][] = [];
  vi.stubGlobal("fetch", async (path: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    calls.push([path, body]);
    if (body.action === "preview") return Response.json({ preview: { id: "trial", stats } });
    if (body.action === "start") return Response.json({ run: { id: "trial", guild: "22", channel: "33", stats, state: "running" } });
    if (body.action === "stop") return Response.json({ run: { id: "trial", guild: "22", channel: "33", stats, state: "stopped" } });
    return Response.json({ bot: null });
  });
  const view = render(() => <DiscordMaintenance source={source} />);
  fireEvent.click(view.getByText("Maintenance"));
  await waitFor(() => expect(calls[0]?.[1]).toEqual({ action: "status" }));
  expect(view.queryByText("Disabled")).toBeNull();
  fireEvent.change(view.getByLabelText("Server"), { target: { value: "22" } });
  expect(view.getByText("Preview")).toBeDisabled();
  fireEvent.input(view.getByPlaceholderText("Paste ID from Discord"), { target: { value: "33" } });
  await waitFor(() => expect(view.getByText("Preview")).toBeEnabled());
  fireEvent.click(view.getByText("Preview"));
  expect(await view.findByText("Backfill 4 lists")).toBeDisabled();
  expect(calls.at(-1)?.[1]).toEqual({ action: "preview", guild: "22", channel: "33" });
  fireEvent.click(view.getByText("Set bot token"));
  fireEvent.input(view.getByLabelText("Bot token"), { target: { value: "synthetic" } });
  fireEvent.click(view.getByText("Save bot token"));
  await view.findByText("Remove");
  expect(calls.at(-1)).toEqual(["/api/secrets/DISCORD_BOT_TOKEN", { value: "synthetic", origin: null }]);
  fireEvent.click(view.getByText("Backfill 4 lists"));
  fireEvent.click(await view.findByText("Stop"));
  await view.findByText(/Stopped/);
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
