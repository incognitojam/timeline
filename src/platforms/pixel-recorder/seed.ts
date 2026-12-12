import { inflateSync } from "node:zlib";
import type { SeedSource } from "../../seed/context";
import { importPixelRecording } from "./parser";
import { pixelRecorderMeta } from "./meta";

// Twelve seconds of silent AAC with a synthetic timed metadata track.
export function sample(start: Date) {
  const bytes = inflateSync(
    Buffer.from(
      "eJztVk9rE1EQn/2TPy6tltDaVSOs0F6K2SZpDAoq8aQHBUH0UATZ5G3StfuPfS+BCkKOngQ/Rr+D3vwAfgKpoNCjiAdvdWZ302ySWhSPzZBhZt6b9+bNbOb3HgCUu2IvfNS4ZwDIQNLhgYdcB4BiN7JtAGXRY5b4LMNDa9BpVs2tmlmr1kGuts5LulGY85zPCmNTcGoGlJvaRS3fsyJm+6X8/VjqhwXjl6ataLnQtXxeysfC1D9dMA5KuKQxmhKlvPaYpP7dNIZ17YpWjAJue1a0Vzo30kz9a934eQOg8NoLggGud73BDoMJUg4BzAOQgH5jkia9pu0WnEoyQO6SiKxd1J+L3TimMrsbxs2MSf8ed81mgqMs2y4X4xW0r5quVd95zLFQMTw2nfvdIcg/4OnH2KjsMDcazfCg72c9n6DNHlg+c23yUW97jt9FZYl7E5uusWS8zCK7m0lhoR+5RqKrwEXbRf0lF5xlfLa9sGHNpC3BUnpUoqbNGSUMynA4XMdJFeVqayX2XHxDlc/hSG65+Owb5FGTZEqdi7hMRGS/j8sTRyETyniSTiYy8YdEKkWce5XJkMYpnDrnOZ8hXuaiE0BC1B/XkS/zXsjIiAKXOpqaSTo6Auqodi+E8Uymo6DdZ4L6fNuzxajfr2XBBwErssLQhQxVnATh1vdFQMe4ineIlW5Iz6ouPqtqTXxWVXHs7SnQKyfif6FX2vgzrKZXykmZjTM+pi8plC74Yyj9CxiF/RRG70zBaAWDHN8FVEanYwkn8DexKD7vRE5I1ot67KBnkJEWY3VW6budhIhyKstTiEjjW8g3YeZfotz6DRxW8mk=",
      "base64",
    ),
  );
  bytes.writeUInt32BE(start.getTime() / 1000 + 12 + 2082844800, bytes.indexOf("mvhd") + 8);
  const day = start.toLocaleDateString("en-GB", { day: "numeric", month: "short" }).replace("Sept", "Sep");
  return { bytes, file: day + " at " + start.toTimeString().slice(0, 5).replace(":", "_") + ".m4a" };
}

export const pixelRecorderSeed: SeedSource = {
  name: pixelRecorderMeta.id,
  produces: { [pixelRecorderMeta.id]: pixelRecorderMeta.sources[0].eventTypes.slice() },
  async seed(ctx) {
    const start = ctx.localDate(ctx.anchorDate, 12, 15, 55);
    const { file, bytes } = sample(start);
    await importPixelRecording(ctx.db, ctx.writeStaged(pixelRecorderMeta.id, file, bytes));
  },
};
