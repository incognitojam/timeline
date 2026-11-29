import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { deleteSecret, getSecret, getSecretStatus, secretsFilePath, setSecret } from "./secrets";

const NAME = "EXAMPLE_TEST_TOKEN";
const ORIGIN = "https://media.example.com";

beforeEach(() => {
  delete process.env[NAME];
  rmSync(secretsFilePath(), { force: true });
});
afterEach(() => {
  delete process.env[NAME];
  rmSync(secretsFilePath(), { force: true });
});

test("a stored secret is owner-only, written without leftovers, and kept for its origin", () => {
  expect(getSecret(NAME, { origin: ORIGIN })).toBeUndefined();
  setSecret(NAME, "first-value", { origin: ORIGIN });
  setSecret(NAME, "second-value", { origin: ORIGIN });

  expect(statSync(secretsFilePath()).mode & 0o777).toBe(0o600);
  expect(readdirSync(dirname(secretsFilePath())).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  expect(getSecret(NAME, { origin: ORIGIN })).toBe("second-value");
  expect(getSecret(NAME, { origin: "https://other.example.com" })).toBeUndefined();
  expect(getSecret(NAME)).toBeUndefined();
  expect(getSecretStatus(NAME, { origin: ORIGIN })).toMatchObject({ source: "store", origin: ORIGIN });

  deleteSecret(NAME);
  expect(getSecret(NAME, { origin: ORIGIN })).toBeUndefined();
  expect(existsSync(secretsFilePath())).toBe(true);
});

test("the environment wins, for any origin", () => {
  setSecret(NAME, "stored-value", { origin: ORIGIN });
  process.env[NAME] = "environment-value";
  expect(getSecret(NAME, { origin: "https://other.example.com" })).toBe("environment-value");
  expect(getSecretStatus(NAME, { origin: ORIGIN })).toEqual({ source: "environment", updatedAt: null, origin: null });
  process.env[NAME] = "";
  expect(getSecret(NAME, { origin: ORIGIN })).toBe("stored-value");
});

test("an unreadable or loosely permitted file fails without showing its contents", () => {
  writeFileSync(secretsFilePath(), '{"version":1,"secrets":{"X":{"value":"leaked-secret-text"', { mode: 0o600 });
  expect(() => getSecret(NAME)).toThrow("is not valid JSON");
  try {
    getSecret(NAME);
  } catch (error) {
    expect(String(error)).not.toContain("leaked-secret-text");
  }

  writeFileSync(secretsFilePath(), JSON.stringify({ version: 1, secrets: { "leaked-secret-text": { value: "x" } } }), { mode: 0o600 });
  try {
    getSecret(NAME);
    throw new Error("expected a malformed entry to throw");
  } catch (error) {
    expect(String(error)).toContain("has an invalid entry");
    expect(String(error)).not.toContain("leaked-secret-text");
  }

  rmSync(secretsFilePath());
  setSecret(NAME, "value", { origin: ORIGIN });
  chmodSync(secretsFilePath(), 0o644);
  expect(() => getSecret(NAME, { origin: ORIGIN })).toThrow("chmod 600");
});

test("a directory others can write is refused; a group-writable one is not", () => {
  setSecret(NAME, "value", { origin: ORIGIN });
  const directory = dirname(secretsFilePath());
  const mode = statSync(directory).mode & 0o777;
  try {
    chmodSync(directory, mode | 0o020);
    expect(getSecret(NAME, { origin: ORIGIN })).toBe("value");
    chmodSync(directory, mode | 0o002);
    expect(() => getSecret(NAME, { origin: ORIGIN })).toThrow("not be writable by others");
    expect(() => setSecret(NAME, "other", { origin: ORIGIN })).toThrow("not be writable by others");
  } finally {
    chmodSync(directory, mode);
  }
});
