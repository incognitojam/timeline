import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMsgstore, encryptCrypt15, type FixtureMessage } from "./msgstore-fixture";

/** Made up for the tests. */
const KEY_HEX = "0f1e2d3c4b5a69780f1e2d3c4b5a69780f1e2d3c4b5a69780f1e2d3c4b5a6978";
const ALICE = "447700900001@s.whatsapp.net";

const backup = (messages: FixtureMessage[], keyHex = KEY_HEX) =>
  encryptCrypt15(buildMsgstore({ chats: [{ jid: ALICE }], messages }).serialize(), Buffer.from(keyHex, "hex"));

const message = (n: number): FixtureMessage => ({ chat: ALICE, fromMe: n % 2 === 0, keyId: `3EB0000${n}`, timestamp: Date.UTC(2026, 11, 1, 9, n), text: `message ${n}` });

describe("whatsapp-backup inbox source", () => {
  it("imports a dropped backup, skips a copy, adds only what a later one adds, and leaves an undecryptable one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "whatsapp-inbox-"));
    try {
      const root = join(dir, "inbox");
      mkdirSync(root);
      const first = backup([message(1), message(2)]);
      const reacted = { ...message(1), reactions: [{ emoji: "👏", fromMe: true, timestamp: message(2).timestamp }] };
      const resultPath = join(dir, "result.json");
      const script = `
        import { copyFileSync, writeFileSync } from "node:fs";
        import { processSource } from ${JSON.stringify(join(import.meta.dir, "../../inbox/process.ts"))};
        import { getDb } from ${JSON.stringify(join(import.meta.dir, "../../db/schema.ts"))};
        const root = ${JSON.stringify(root)};
        const source = { type: "local", local: root, parser: "whatsapp-backup", account: "+447700900000", patterns: ["*.crypt15"] };
        const config = { sources: { whatsapp: source }, inbox_path: root };
        const count = () => getDb().query("SELECT count(*) AS n FROM events WHERE source = 'whatsapp'").get().n;
        const step = async (file, bytes) => {
          if (bytes) writeFileSync(root + "/" + file, Buffer.from(bytes, "base64"));
          const result = await processSource(config, "whatsapp", source, {});
          const { reaction_count } = getDb().query("SELECT reaction_count FROM messages WHERE source='whatsapp' ORDER BY timestamp LIMIT 1").get();
          return { result, events: count(), reaction_count };
        };
        const out = [];
        out.push(await step("msgstore-2026-12-01.db.crypt15", ${JSON.stringify(Buffer.from(first).toString("base64"))}));
        out.push(await step("msgstore-2026-12-01-copy.db.crypt15", ${JSON.stringify(Buffer.from(first).toString("base64"))}));
        out.push(await step("msgstore-2026-12-02.db.crypt15", ${JSON.stringify(Buffer.from(backup([reacted, message(2), message(3)])).toString("base64"))}));
        out.push(await step("msgstore-2026-12-03.db.crypt15", ${JSON.stringify(Buffer.from(backup([message(4)], "1".repeat(64))).toString("base64"))}));
        await Bun.write(${JSON.stringify(resultPath)}, JSON.stringify(out));
      `;
      const child = Bun.spawn([process.execPath, "-e", script], {
        env: { ...process.env, TIMELINE_DB_PATH: join(dir, "timeline.db"), WHATSAPP_BACKUP_KEY: KEY_HEX },
        stdout: "pipe",
        stderr: "pipe",
      });
      const code = await child.exited;
      const stderr = await new Response(child.stderr).text();
      expect({ code, stderr }).toMatchObject({ code: 0 });
      expect(stderr).not.toContain(KEY_HEX);
      const [added, copy, later, wrongKey] = await Bun.file(resultPath).json();
      expect(added).toMatchObject({ events: 2, reaction_count: null, result: { filesProcessed: 1, eventsAdded: 2, errors: [] } });
      // The tracker skips identical bytes under any name.
      expect(copy).toMatchObject({ events: 2, result: { filesProcessed: 0, eventsAdded: 0, errors: [] } });
      expect(later).toMatchObject({ events: 3, reaction_count: 1, result: { filesProcessed: 1, eventsAdded: 1, errors: [] } });
      expect(wrongKey).toMatchObject({ events: 3, result: { filesProcessed: 0 } });
      expect(wrongKey.result.errors).toEqual([
        "msgstore-2026-12-03.db.crypt15: Could not decrypt with WHATSAPP_BACKUP_KEY: the key is probably wrong, or the backup is protected by a password or passkey instead of the 64-digit key",
      ]);
      expect(JSON.stringify(wrongKey)).not.toContain(KEY_HEX);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
