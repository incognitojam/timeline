import { expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../../db/schema";
import { Database } from "../../db/sqlite";
import { inboxParser } from "../../inbox/process";
import { processAutoDetectZip, processSpotifyZip } from "../../inbox/zip-handlers";

test("the Spotify inbox imports extended history under the chosen account, just like auto-detect", async () => {
  expect(inboxParser("spotify-history")).toMatchObject({
    account: "required", eventSource: "spotify", defaultPatterns: ["*.zip"], uploadExtension: ".zip", tokenEligible: false,
  });
  const root = await mkdtemp(join(tmpdir(), "spotify-inbox-"));
  const file = "Spotify Extended Streaming History/Streaming_History_Audio_2026_0.json";
  const play = {
    ts: "2026-01-01T12:00:00Z", ms_played: 60000, platform: "Linux",
    master_metadata_track_name: "Example track", spotify_track_uri: "spotify:track:example",
  };
  await Bun.write(join(root, file), "\uFEFF" + JSON.stringify([play, play, { ...play, ts: "2026-01-01T12:01:00Z", ms_played: 500 }]));
  await Bun.$`zip -q history.zip ${file}`.cwd(root);
  const zip = join(root, "history.zip");
  using db = new Database(":memory:");
  initDb(db);
  await expect(processSpotifyZip(db, zip, null)).rejects.toThrow("account");
  expect(await processSpotifyZip(db, zip, "personal")).toBe(1);
  expect(await processAutoDetectZip(db, zip, "personal")).toMatchObject({ detectedType: "spotify", eventsAdded: 0 });
  expect(db.query("SELECT source, source_account, title, timestamp, raw_data FROM events").all()).toEqual([
    { source: "spotify", source_account: "personal", title: "Example track", timestamp: play.ts, raw_data: JSON.stringify(play) },
  ]);
});

test("the Spotify inbox rejects unrelated exports, short history and linked JSON files", async () => {
  const root = await mkdtemp(join(tmpdir(), "spotify-inbox-"));
  using db = new Database(":memory:");
  initDb(db);
  for (const file of ["comments.csv", "StreamingHistory0.json"]) {
    await Bun.write(join(root, file), "[]");
    await Bun.$`zip -q ${file}.zip ${file}`.cwd(root);
    await expect(processSpotifyZip(db, join(root, file + ".zip"), "personal")).rejects.toThrow("Extended Streaming History");
  }
  const dir = "Spotify Extended Streaming History";
  await mkdir(join(root, dir));
  await symlink(join(root, "StreamingHistory0.json"), join(root, dir, "Streaming_History_Audio.json"));
  await Bun.$`zip -qyr linked.zip ${dir}`.cwd(root);
  await expect(processSpotifyZip(db, join(root, "linked.zip"), "personal")).rejects.toThrow("regular files");
  expect(db.query("SELECT count(*) AS n FROM events").get()).toEqual({ n: 0 });
});

test("a malformed part leaves no partial Spotify history under an unlocked account", async () => {
  const root = await mkdtemp(join(tmpdir(), "spotify-inbox-"));
  const dir = "Spotify Extended Streaming History";
  const play = { ts: "2026-01-01T12:00:00Z", ms_played: 60000, platform: "Linux", spotify_track_uri: "spotify:track:example" };
  await Bun.write(join(root, dir, "Streaming_History_Audio_0.json"), JSON.stringify([play]));
  await Bun.write(join(root, dir, "Streaming_History_Audio_1.json"), JSON.stringify([{ ...play, ts: "2026-01-01" }]));
  await Bun.$`zip -qr mixed.zip ${dir}`.cwd(root);
  using db = new Database(":memory:");
  initDb(db);
  await expect(processSpotifyZip(db, join(root, "mixed.zip"), "personal")).rejects.toThrow("Spotify history");
  expect(db.query("SELECT count(*) AS n FROM events").get()).toEqual({ n: 0 });
});
