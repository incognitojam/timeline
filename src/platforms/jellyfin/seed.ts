import type { SeedSource } from "../../seed/context";
import { reconcileActivity } from "./activity";
import { storeArtwork } from "./artwork";
import { saveSession } from "./parser";
export const jellyfinSeed: SeedSource = {
  name: "jellyfin",
  produces: { jellyfin: ["jellyfin:movie", "jellyfin:episode", "jellyfin:activity"] },
  async seed(ctx) {
    const plays = [
      { time: "13:10", name: "The Moonlit Parcel", episode: 3, seconds: 2545, hue: 218 },
      { time: "15:30", name: "Salt Road", seconds: 5400, hue: 15 },
      { time: "18:00", name: "A Clock for Rain", seconds: 600 },
      { time: "19:30", name: "The Last Ferry", episode: 4, seconds: 1200, hue: 175 },
      { time: "19:55", name: "The Last Ferry", episode: 4, seconds: 1320 },
      { time: "20:20", name: "The Lookout", episode: 5, seconds: 2400, hue: 335 },
    ];
    for (const [i, play] of plays.entries()) {
      const user = (play.episode ? "1" : "2").repeat(32);
      const account = "synthetic/" + user;
      const id = String(play.episode ?? i).repeat(32);
      const item = play.episode
        ? { Id: id, Name: play.name, SeriesName: "Harbour Lights", ParentIndexNumber: 2, IndexNumber: play.episode }
        : undefined;
      saveSession(
        ctx.db, account,
        {
          UserId: user,
          ItemId: id,
          RowId: String(i + 1),
          DateCreated: ctx.anchorDate + " " + play.time + ":00",
          ItemType: play.episode ? "Episode" : "Movie",
          ItemName: play.episode ? `Harbour Lights - s02e0${play.episode} - ${play.name}` : play.name,
          ClientName: "Example Player",
          DeviceName: "Example Screen",
          PlaybackMethod: "DirectPlay",
          PlayDuration: String(play.seconds),
        },
        "UTC", item,
      );
      if (play.hue !== undefined) {
        await storeArtwork(ctx.db, account, id, await ctx.image({ width: 384, height: 216, hue: play.hue, variant: i }));
      }
    }
    const user = "1".repeat(32);
    const account = "synthetic/" + user;
    const evidence = {
      Id: 1,
      UserId: user,
      ItemId: "7".repeat(32),
      Type: "VideoPlayback",
      DateCreated: ctx.anchorDate + " 11:00:00",
      Name: "Viewer is playing Copper Meadow on Screen",
      item: null,
    };
    ctx.db.run("INSERT INTO jellyfin_activity_evidence VALUES (?,?,?,?)", [
      "synthetic",
      user,
      1,
      JSON.stringify(evidence),
    ]);
    reconcileActivity(ctx.db, account, "UTC");
  },
};
