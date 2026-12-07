/**
 * Decrypts WhatsApp's end-to-end encrypted Android backup (`msgstore.db.crypt15`)
 * in memory. Layout and key derivation follow WhatsApp-Chat-Exporter's
 * `android_crypt.py` (MIT):
 *
 *   [0]            length N of the protobuf header that starts at [2]
 *   [1]            feature flag (message backups)
 *   [2..N+2)       header; the IV is its first nested field, at [8..24)
 *   [N+2..-32)     AES-256-GCM ciphertext of the zlib-compressed SQLite file
 *   [-32..-16)     GCM tag
 *   [-16..)        MD5 of everything before it
 *
 * The file key is HKDF-SHA256 of the 64-digit root key with a zero salt and
 * the info "backup encryption".
 */
import { createDecipheriv, createHash, hkdfSync } from "node:crypto";
import { inflateSync } from "node:zlib";
import { getSecret } from "../../config/secrets";

export const BACKUP_KEY_VARIABLE = "WHATSAPP_BACKUP_KEY";

/** Field 1 varint 1, then field 3 (16-byte IV wrapped in a nested message). */
const HEADER_PREFIX = Uint8Array.from([0x08, 0x01, 0x1a, 0x12, 0x0a, 0x10]);
const IV_OFFSET = 8;
const TAG_LENGTH = 16;
const CHECKSUM_LENGTH = 16;

/** The root key from WHATSAPP_BACKUP_KEY. Errors name the variable, never its value. */
export function backupKey(): Buffer {
  const value = getSecret(BACKUP_KEY_VARIABLE);
  if (value === undefined) {
    throw new Error(`${BACKUP_KEY_VARIABLE} is not set: add WhatsApp's 64-digit backup key to ~/.config/timeline/env`);
  }
  // WhatsApp shows the key in groups of four.
  const hex = value.replace(/\s+/g, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(`${BACKUP_KEY_VARIABLE} is not a 64-digit backup key (expected 64 hexadecimal characters)`);
  }
  return Buffer.from(hex, "hex");
}

export function fileKey(rootKey: Uint8Array): Buffer {
  return Buffer.from(hkdfSync("sha256", rootKey, Buffer.alloc(32), "backup encryption", 32));
}

const TRUNCATED = "WhatsApp backup is truncated or corrupt";

/** The decrypted SQLite file. Nothing is written to disk. */
export function decryptCrypt15(file: Uint8Array, rootKey: Uint8Array): Uint8Array {
  const headerLength = file[0];
  if (headerLength === undefined) throw new Error(TRUNCATED);
  const start = headerLength + 2;
  // A compressed SQLite file is never empty.
  if (file.length <= start + TAG_LENGTH + CHECKSUM_LENGTH) throw new Error(TRUNCATED);
  if (headerLength < IV_OFFSET + 16 - 2 || !HEADER_PREFIX.every((byte, i) => file[2 + i] === byte)) {
    throw new Error("Not a WhatsApp crypt15 message backup (unrecognised header)");
  }
  const decipher = createDecipheriv("aes-256-gcm", fileKey(rootKey), file.subarray(IV_OFFSET, IV_OFFSET + 16));
  decipher.setAuthTag(file.subarray(file.length - TAG_LENGTH - CHECKSUM_LENGTH, file.length - CHECKSUM_LENGTH));
  // GCM's final() adds no bytes, so update()'s output is the whole result; it is used only once final() authenticates it.
  const compressed = decipher.update(file.subarray(start, file.length - TAG_LENGTH - CHECKSUM_LENGTH));
  try {
    decipher.final();
  } catch {
    // The checksum only hints at the cause: a file that fails it was damaged in transit.
    const checksum = createHash("md5").update(file.subarray(0, file.length - CHECKSUM_LENGTH)).digest();
    if (!checksum.equals(file.subarray(file.length - CHECKSUM_LENGTH))) throw new Error(TRUNCATED);
    throw new Error(
      `Could not decrypt with ${BACKUP_KEY_VARIABLE}: the key is probably wrong, or the backup is protected by a password or passkey instead of the 64-digit key`,
    );
  }
  let plain: Buffer;
  try {
    plain = inflateSync(compressed);
  } catch (error) {
    if (error instanceof RangeError || (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error("Decrypted WhatsApp backup is too large to open in memory");
    }
    throw new Error("Decrypted WhatsApp backup is not compressed as expected");
  }
  if (!plain.subarray(0, 16).equals(Buffer.from("SQLite format 3\0"))) {
    throw new Error("Decrypted WhatsApp backup is not a SQLite database");
  }
  // Header bytes 18-19 are 2 for a WAL-mode database, which SQLite can't
  // query once deserialized. The backup is one self-contained file, so mark
  // it as a rollback-journal database instead.
  if (plain[18] === 2 && plain[19] === 2) {
    plain[18] = 1;
    plain[19] = 1;
  }
  return plain;
}
