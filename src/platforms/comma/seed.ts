import type { SeedSource } from "../../seed/context";
import { DAY, importDrives } from "./parser";

export const commaSeed: SeedSource = {
  name: "comma",
  produces: { comma: ["drive"] },
  async seed(ctx) {
    const device = "a".repeat(16);
    const start = ctx.localDate(ctx.anchorDate, 8, 30).getTime();
    importDrives(ctx.db, device, [{
      fullname: device + "|00000001--abcdef",
      start_time_utc_millis: start,
      end_time_utc_millis: start + 24 * 60_000,
      distance: 12.4,
    }], start, start + DAY);
  },
};
