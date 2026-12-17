import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SeedContext, SeedSource } from "../../seed/context";
import { GROUP_CHATS, peopleOn, personByKey, SELF } from "../../seed/persona";
import type { PersonKey } from "../../seed/persona";
import { chatSession, type ChatLine, type Topic } from "../../seed/sources/messaging-b-data";
import { buildMsgstore, type FixtureChat, type FixtureMessage } from "./msgstore-fixture";
import { EVENT_SOURCE, importMsgstore, openMsgstore } from "./parser";

const NAME = "whatsapp";
const DAYS = 365;
const TOPICS: Partial<Record<PersonKey, readonly Topic[]>> = {
  sam: ["friend", "gaming"],
  theo: ["gaming", "music"],
  luis: ["friend", "hike"],
};
/** Someone in the group the phone knows only by a LID. */
const STRANGER_LID = "100000000000001@lid";

const jidFor = (key: PersonKey) => `${personByKey(key).phone.slice(1)}@s.whatsapp.net`;

export const whatsappSeed: SeedSource = {
  name: NAME,
  produces: { [EVENT_SOURCE]: ["message:dm", "message:group"] },
  async seed(ctx: SeedContext) {
    const rng = ctx.rng(NAME);
    const reactions = ctx.rng("whatsapp-reactions");
    const groupSpec = GROUP_CHATS.whatsapp?.[0];
    if (!groupSpec) throw new Error("persona has no whatsapp group chat");
    const groupJid = "120363000000000001@g.us";
    const contacts = peopleOn("whatsapp");
    const chats: FixtureChat[] = [...contacts.map((p) => ({ jid: jidFor(p.key) })), { jid: groupJid, subject: groupSpec.name }];
    const messages: FixtureMessage[] = [];
    let key = 0;
    const nextKey = () => `3EB0${(key++).toString(16).toUpperCase().padStart(16, "0")}`;
    const push = (chat: string, lines: ChatLine[], group: boolean) => {
      for (const line of lines) {
        const fromMe = line.from === "alex";
        messages.push({
          chat,
          fromMe,
          keyId: nextKey(),
          timestamp: line.at.getTime(),
          text: line.text,
          reactions: !fromMe && reactions.chance(0.1)
            ? [{ emoji: reactions.pick(["👍", "❤️", "😂"]), fromMe: true, timestamp: line.at.getTime() + 5000 }]
            : undefined,
          ...(group && !fromMe ? { sender: jidFor(line.from) } : {}),
        });
      }
    };

    for (const day of ctx.recentDays(DAYS)) {
      for (const person of contacts) {
        const topics = TOPICS[person.key];
        if (!topics) throw new Error(`WhatsApp contact ${person.key} has no topics`);
        if (rng.chance(0.02 * person.closeness)) push(jidFor(person.key), chatSession(ctx, rng, day, topics, person.key), false);
      }
      if (rng.chance(day.isWeekend ? 0.4 : 0.1)) {
        const them = rng.pick(groupSpec.members);
        push(groupJid, chatSession(ctx, rng, day, ["friend"], them, groupSpec.members.filter((k) => k !== them)), true);
        if (rng.chance(0.2)) {
          const at = ctx.localDate(day.date, 21, rng.int(0, 59));
          messages.push({ chat: groupJid, fromMe: false, keyId: nextKey(), timestamp: at.getTime(), text: "count me in for next time", sender: STRANGER_LID });
        }
      }
    }

    const path = join(ctx.stage(NAME), "msgstore.db");
    const built = buildMsgstore({ chats, messages });
    writeFileSync(path, built.serialize());
    built.close();
    const msgstore = await openMsgstore(path);
    await ctx.inTransaction(async () =>
      importMsgstore(ctx.db, msgstore, { sourceAccount: SELF.phone, importBatch: `${EVENT_SOURCE}-${SELF.phone}-seed` }),
    );
    msgstore.close();

    ctx.identify("alex", `phone:${SELF.phone}`);
    for (const memberKey of new Set([...contacts.map((p) => p.key), ...groupSpec.members])) {
      ctx.identify(memberKey, `phone:${personByKey(memberKey).phone}`);
    }
  },
};
