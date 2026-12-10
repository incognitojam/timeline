import type { SeedSource } from "../../seed/context";
import { reconcileActivity } from "./activity";
import { saveSession } from "./parser";
export const jellyfinSeed: SeedSource = {
  name: "jellyfin",
  produces: { jellyfin: ["jellyfin:movie", "jellyfin:episode", "jellyfin:activity"] },
  async seed(ctx) {
    const plays = [
      {
        time: "13:10:00",
        kind: "Episode",
        name: "Harbour Lights - s02e03 - The Moonlit Parcel",
        seconds: 2545,
        item: {
          Name: "The Moonlit Parcel",
          SeriesName: "Harbour Lights",
          SeriesId: "8".repeat(32),
          ParentIndexNumber: 2,
          IndexNumber: 3,
          ProductionYear: 2023,
          RunTimeTicks: 26_400_000_000,
          Overview:
            "A parcel with no return address turns up at the night ferry office, and Odile has until the morning sailing to work out who on the island was meant to open it.",
          Genres: ["Mystery", "Drama"],
        },
      },
      // The server knew this film but held no overview for it.
      {
        time: "15:30:00",
        kind: "Movie",
        name: "Salt Road",
        seconds: 5400,
        item: { Name: "Salt Road", ProductionYear: 2021, RunTimeTicks: 61_200_000_000 },
      },
      // Deleted from the server before any sync asked about it: only the logged title is left.
      { time: "18:00:00", kind: "Movie", name: "A Clock for Rain", seconds: 600, item: undefined },
    ];
    for (const [i, play] of plays.entries()) {
      const user = String((i % 2) + 1).repeat(32);
      const id = String(i + 3).repeat(32);
      saveSession(
        ctx.db,
        "synthetic/" + user,
        {
          UserId: user,
          ItemId: id,
          RowId: String(i + 1),
          DateCreated: ctx.anchorDate + " " + play.time,
          ItemType: play.kind,
          ItemName: play.name,
          ClientName: "Example Player",
          DeviceName: "Example Screen",
          PlaybackMethod: "DirectPlay",
          PlayDuration: String(play.seconds),
        },
        "UTC",
        play.item && { Id: id, ...play.item },
      );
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
