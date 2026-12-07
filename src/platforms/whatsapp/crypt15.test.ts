import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "../../db/sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKUP_KEY_VARIABLE, backupKey, decryptCrypt15 } from "./crypt15";
import { buildMsgstore, encryptCrypt15 } from "./msgstore-fixture";
import { importBackupFile, inspectMsgstore, openBackup } from "./parser";

/** Made up for the tests. */
const KEY_HEX = "0f1e2d3c4b5a69780f1e2d3c4b5a69780f1e2d3c4b5a69780f1e2d3c4b5a6978";
const OTHER_KEY_HEX = "1".repeat(64);
const key = Buffer.from(KEY_HEX, "hex");

const plain = () =>
  buildMsgstore({
    chats: [{ jid: "447700900001@s.whatsapp.net" }],
    messages: [{ chat: "447700900001@s.whatsapp.net", fromMe: false, keyId: "3EB00001", timestamp: Date.UTC(2026, 11, 1), text: "hello" }],
  }).serialize();

describe("crypt15 decryption", () => {
  it("returns the SQLite file that was encrypted", () => {
    const original = plain();
    expect(Buffer.from(decryptCrypt15(encryptCrypt15(original, key), key)).equals(Buffer.from(original))).toBe(true);
  });

  it("refuses a file encrypted with another key, without naming the key", () => {
    const file = encryptCrypt15(plain(), Buffer.from(OTHER_KEY_HEX, "hex"));
    expect(() => decryptCrypt15(file, key)).toThrow(`Could not decrypt with ${BACKUP_KEY_VARIABLE}: the key is probably wrong`);
  });

  it("calls a cut-off or altered file truncated or corrupt rather than a wrong key", () => {
    const file = encryptCrypt15(plain(), key);
    expect(() => decryptCrypt15(file.subarray(0, file.length - 100), key)).toThrow("WhatsApp backup is truncated or corrupt");
    expect(() => decryptCrypt15(file.subarray(0, 30), key)).toThrow("WhatsApp backup is truncated or corrupt");
    expect(() => decryptCrypt15(new Uint8Array(), key)).toThrow("WhatsApp backup is truncated or corrupt");
    // Header, tag and checksum with no ciphertext between them.
    const empty = Buffer.concat([file.subarray(0, (file[0] ?? 0) + 2), file.subarray(file.length - 32)]);
    expect(() => decryptCrypt15(empty, key)).toThrow("WhatsApp backup is truncated or corrupt");
    const flipped = Uint8Array.from(file);
    flipped[100] = (flipped[100] ?? 0) ^ 0xff;
    expect(() => decryptCrypt15(flipped, key)).toThrow("WhatsApp backup is truncated or corrupt");
  });

  it("refuses a file that is not a crypt15 message backup", () => {
    const file = Uint8Array.from(encryptCrypt15(plain(), key));
    file[2] = 0x10;
    expect(() => decryptCrypt15(file, key)).toThrow("unrecognised header");
  });
});

describe("opening a backup", () => {
  let dir: string;
  let saved: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "whatsapp-crypt15-"));
    saved = process.env[BACKUP_KEY_VARIABLE];
    process.env[BACKUP_KEY_VARIABLE] = KEY_HEX;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env[BACKUP_KEY_VARIABLE];
    else process.env[BACKUP_KEY_VARIABLE] = saved;
  });

  it("opens a checkpointed WAL-mode database, which SQLite can't query deserialized as it is", async () => {
    const path = join(dir, "wal.db");
    writeFileSync(path, plain());
    const wal = new Database(path);
    wal.exec("PRAGMA journal_mode = WAL");
    wal.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    wal.close();
    const bytes = readFileSync(path);
    expect([bytes[18], bytes[19]]).toEqual([2, 2]);
    expect(() => Database.deserialize(bytes, { readonly: true }).query("SELECT count(*) FROM message").get()).toThrow();
    writeFileSync(join(dir, "msgstore-2026-12-01.db.crypt15"), encryptCrypt15(bytes, key));
    const msgstore = await openBackup(join(dir, "msgstore-2026-12-01.db.crypt15"));
    expect(inspectMsgstore(msgstore)).toContain("message (1 rows)");
  });

  it("checks the key before reading the file", async () => {
    delete process.env[BACKUP_KEY_VARIABLE];
    // The file doesn't exist, so reading it first would fail differently.
    await expect(openBackup(join(dir, "msgstore-2026-12-01.db.crypt15"))).rejects.toThrow(`${BACKUP_KEY_VARIABLE} is not set`);
  });

  it("reports a backup it can't read without its path", async () => {
    await expect(openBackup(join(dir, "+447700900000", "msgstore-2026-12-01.db.crypt15"))).rejects.toThrow(/^WhatsApp backup file could not be read$/);
  });

  it("takes only encrypted backups through the inbox", async () => {
    const path = join(dir, "msgstore.db");
    writeFileSync(path, plain());
    const db = new Database(":memory:");
    await expect(importBackupFile(db, path, "+447700900000")).rejects.toThrow("Only encrypted WhatsApp backups (.crypt15)");
  });
});

describe("backup key", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[BACKUP_KEY_VARIABLE];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[BACKUP_KEY_VARIABLE];
    else process.env[BACKUP_KEY_VARIABLE] = saved;
  });

  it("reads the key from the environment, in WhatsApp's groups of four", () => {
    process.env[BACKUP_KEY_VARIABLE] = KEY_HEX.match(/.{4}/g)?.join(" ");
    expect(backupKey().equals(key)).toBe(true);
  });

  it("names the variable when it is missing", () => {
    delete process.env[BACKUP_KEY_VARIABLE];
    expect(() => backupKey()).toThrow(`${BACKUP_KEY_VARIABLE} is not set`);
  });

  it("names the variable, never the value, when it is malformed", () => {
    const malformed = `${KEY_HEX.slice(0, 60)}zzzz`;
    process.env[BACKUP_KEY_VARIABLE] = malformed;
    let message = "";
    try {
      backupKey();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(`${BACKUP_KEY_VARIABLE} is not a 64-digit backup key`);
    expect(message).not.toContain(malformed.slice(0, 8));
  });
});
