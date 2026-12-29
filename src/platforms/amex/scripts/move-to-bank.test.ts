import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxSourceConfig } from "../../../config/types";
import { initAppStateDb } from "../../../db/app-state";
import { wrapDatabase } from "../../../db/pool";
import { initDb } from "../../../db/schema";
import { constants, Database } from "../../../db/sqlite";
import { getStats } from "../../../db/stats";
import { importStatement } from "../../bank/parser";
import { importAmexData } from "../parser";
import { type Mode, moveToBank, UNDO_FILE } from "./move-to-bank";

const HEADINGS = "Date,Description,Card Member,Account #,Amount,Extended Details,Appears On Your Statement As,Address,Town/City,Postcode,Country,Reference,Category";
const purchase = (n: number, day: number, amount: string, details = "", category = "General Purchases-Groceries") =>
  `${String(day).padStart(2, "0")}/01/2026,SHOP ${n}          EXAMPLETON,A CARDHOLDER,-12345,${amount},${details},SHOP ${n},"${n} EXAMPLE ROAD\nSUITE ${n}",EXAMPLETON,ZZ1 1ZA,EXAMPLELAND,'AT26${String(n).padStart(19, "0")}',${category}`;
const payment = (n: number, day: number) => `${day}/01/2026,PAYMENT RECEIVED - THANK YOU,A CARDHOLDER,-12345,-100.00,,PAYMENT RECEIVED - THANK YOU,,,,,'100026${String(n).padStart(17, "0")}',`;
const ROWS = [
  payment(9, 25), purchase(1, 15, "12.50", "GOODS"), purchase(2, 14, "3.20", "", "Entertainment-Bars & Cafés"), purchase(3, 13, "-40.00"),
  purchase(4, 12, '"1,060.00"', "", "Business Services-Health Care Services"), purchase(5, 9, "3.82", "Foreign Spend Amount: 5.00 EXAMPLE DOLLAR", "Travel-Rail Services"),
];
const NEWER = [purchase(6, 28, "7.00"), ...ROWS];
const csv = (rows: readonly string[]) => [HEADINGS, ...rows].join("\n");
const SOURCE = { type: "local", local: "cards", parser: "amex", account: "private-account", patterns: ["activity*.csv"] } satisfies InboxSourceConfig;
/** Anything of these in what is printed is a leak. */
const PRIVATE = /SHOP|EXAMPLE|PAYMENT RECEIVED|AT26|1000260|12\.50|1,?060|private-account/i;

let dir: string;
let paths: { timeline: string; appState: string };
const open = (path: string) => new Database(path);
const undoFile = () => join(dir, UNDO_FILE);

function using<T>(path: string, run: (db: Database) => T): T {
  const db = open(path);
  try {
    return run(db);
  } finally {
    db.close(true);
  }
}
const rows = (path: string, sql: string) => using(path, (db) => db.query<Record<string, unknown>, []>(sql).all());
/** Every byte the move may touch, and every event it mustn't. */
const everything = () => JSON.stringify([
  rows(paths.timeline, "SELECT * FROM events ORDER BY id"), rows(paths.timeline, "SELECT * FROM event_type_counts ORDER BY source, type"),
  ...["inbox_sources", "sync_log"].map((table) => rows(paths.appState, `SELECT * FROM ${table}`)),
]);
const source = () => JSON.parse(String(rows(paths.appState, "SELECT config FROM inbox_sources WHERE name = 'cards'")[0]?.config)) as InboxSourceConfig;
const statement = (rowsOf: readonly string[]) => {
  const path = join(dir, "activity.csv");
  writeFileSync(path, csv(rowsOf));
  return path;
};

async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    return await run();
  } finally {
    log.mockRestore();
  }
}
async function withTimeline<T>(run: (db: Database) => Promise<T>): Promise<T> {
  const db = open(paths.timeline);
  try {
    return await quietly(() => run(db));
  } finally {
    // Strictly, since the importers' own statements would keep it open.
    db.close(true);
  }
}
/** What stops it says, or "" when it goes ahead. */
function refusal(mode: Mode = "apply"): string {
  try {
    moveToBank(dir, mode);
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const SCRIPT = [process.execPath, join(import.meta.dir, "move-to-bank.ts")];
/** Runs the script as its owner would. */
function command(...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync([...SCRIPT, ...args], { env: process.env });
  return { exitCode, said: `${stdout}${stderr}` };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "amex-move-"));
  paths = { timeline: join(dir, "timeline.db"), appState: join(dir, "app-state.db") };
  await withTimeline(async (db) => {
    initDb(db);
    db.run("INSERT INTO events (source, source_id, source_account, type, timestamp, title, raw_data) VALUES ('manual', 'x', 'x', 'note', '2026-01-15T00:00:00Z', 'Another event', '{}')");
    await importAmexData(db, statement(ROWS), "private-account");
  });
  using(paths.appState, (db) => {
    // As the service leaves it.
    db.run("PRAGMA journal_mode = WAL");
    initAppStateDb(db);
    db.run("INSERT INTO inbox_sources (name, config) VALUES ('cards', ?), ('bank', ?)", [JSON.stringify(SOURCE), JSON.stringify({ ...SOURCE, local: "bank", parser: "bank", account: "bank", accountName: "Everyday" })]);
    db.run("INSERT INTO sync_log (source) VALUES ('amex'), ('bank'), ('spotify')");
  });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a dry run writes nothing, and nothing private is printed", () => {
  const before = everything();
  const said = moveToBank(dir, "check").join("\n");
  expect(said).toContain("Events: 6. Inbox sources: 1. Records of past imports: 1.");
  expect(said).toContain("Dry run: nothing was changed.");
  expect([said, ...moveToBank(dir, "apply"), ...moveToBank(dir, "undo")].join("\n")).not.toMatch(PRIVATE);
  expect(everything()).toBe(before);
});

test("events keep their ids and become what the bank import makes of the same file", async () => {
  const ids = rows(paths.timeline, "SELECT id FROM events WHERE source = 'amex' ORDER BY source_id").map(({ id }) => id);
  moveToBank(dir, "apply");
  const moved = "SELECT id, source_id, type, timestamp, title, content, location_name, tags, raw_data FROM events WHERE source = 'bank' ORDER BY source_id";
  expect(rows(paths.timeline, moved).map(({ id }) => id)).toEqual(ids);
  expect(rows(paths.timeline, "SELECT DISTINCT source, source_account FROM events ORDER BY 1")).toEqual([{ source: "bank", source_account: "private-account" }, { source: "manual", source_account: "x" }]);
  const { statement: settings } = source();
  if (!settings) throw new Error("No columns saved");
  const fresh = new Database(":memory:");
  initDb(fresh);
  await quietly(() => importStatement(fresh, statement(ROWS), "private-account", settings, "UTC"));
  const strip = (list: Record<string, unknown>[]) => list.map(({ id: _, ...event }) => event);
  expect(strip(rows(paths.timeline, moved))).toEqual(strip(fresh.query<Record<string, unknown>, []>(moved).all()));
  fresh.close();
  // Search, and the counts kept beside the events, follow.
  using(paths.timeline, (db) => {
    for (const index of ["events_fts", "events_fts_stemmed"]) db.run(`INSERT INTO ${index}(${index}, rank) VALUES ('integrity-check', 1)`);
    expect(db.query("SELECT source, sum(event_count) AS n FROM event_type_counts GROUP BY source ORDER BY source").all()).toEqual([{ source: "bank", n: 6 }, { source: "manual", n: 1 }]);
  });
  expect(source()).toMatchObject({ parser: "bank", account: "private-account", accountName: "American Express", patterns: ["activity*.csv", "timeline-upload-*.csv"] });
  expect(source().enabled).toBeUndefined();
  expect(rows(paths.appState, "SELECT source FROM sync_log ORDER BY id").map((row) => row.source)).toEqual(["bank", "bank", "spotify"]);
  expect(statSync(undoFile()).mode & 0o777).toBe(0o600);
});

test("patterns that take an on-screen import stay as they are", () => {
  using(paths.appState, (db) => db.run("UPDATE inbox_sources SET config = json_set(config, '$.patterns', json('[\"*.csv\"]')) WHERE name = 'cards'"));
  moveToBank(dir, "apply");
  expect(source().patterns).toEqual(["*.csv"]);
});

test("a later file adds only what is new, and changes nothing", async () => {
  moveToBank(dir, "apply");
  const { statement: settings } = source();
  const put = (list: readonly string[]) => withTimeline((db) => importStatement(db, statement(list), "private-account", settings, "UTC"));
  expect(await put(NEWER)).toEqual({ added: 1, corrected: 0 });
  expect(await put(NEWER.map((row) => row.replaceAll("'", "")))).toEqual({ added: 0, corrected: 0 });
});

test("undoing restores every byte, and the old importer goes on as before", async () => {
  const before = everything();
  moveToBank(dir, "apply");
  expect(everything()).not.toBe(before);
  moveToBank(dir, "undo");
  expect(everything()).toBe(before);
  expect(existsSync(undoFile())).toBe(false);
  expect(refusal("undo")).toContain("nothing to undo");
  expect(await withTimeline((db) => importAmexData(db, statement(NEWER), String(source().account)))).toBe(1);
  expect(moveToBank(dir, "apply").join()).toContain("Events: 7.");
});

/** Moves or undoes in a process that is killed as it reaches some SQL. */
function killedAt(sql: string, mode: Mode): void {
  const program = `
    import { Database } from ${JSON.stringify(join(import.meta.dir, "../../../db/sqlite"))};
    import { moveToBank } from ${JSON.stringify(join(import.meta.dir, "move-to-bank"))};
    for (const name of ["run", "query"]) {
      const real = Database.prototype[name];
      Database.prototype[name] = function (sql, ...rest) {
        if (sql.includes(${JSON.stringify(sql)})) process.kill(process.pid, "SIGKILL");
        return real.call(this, sql, ...rest);
      };
    }
    moveToBank(${JSON.stringify(dir)}, ${JSON.stringify(mode)});`;
  expect(Bun.spawnSync([process.execPath, "-e", program], { env: process.env }).signalCode).toBe("SIGKILL");
}

describe("stopped at any point", () => {
  const LAST_CHANGE = "UPDATE app.sync_log", COMMITTED = "journal_mode = wal";
  /** The time of the move aside. */
  const steady = () => everything().replace(/"updated_at":"[^"]*"/g, "");

  test.each([["apply", LAST_CHANGE], ["apply", COMMITTED], ["undo", LAST_CHANGE], ["undo", COMMITTED]] as const)("%s at \"%s\" has done everything or nothing, and goes either way from there", (mode, sql) => {
    const original = steady();
    moveToBank(dir, "apply");
    const moved = steady();
    if (mode === "apply") moveToBank(dir, "undo");
    const [from, to] = mode === "apply" ? [original, moved] : [moved, original];
    for (const next of ["apply", "undo"] as const) {
      killedAt(sql, mode);
      expect(steady()).toBe(sql === COMMITTED ? to : from);
      moveToBank(dir, next);
      expect(steady()).toBe(next === "apply" ? moved : original);
      expect(existsSync(undoFile())).toBe(next === "apply");
      if (steady() !== from) moveToBank(dir, mode === "apply" ? "undo" : "apply");
    }
  });

  test("the old importer goes on, and what it adds and its new settings move too", async () => {
    using(paths.timeline, (db) => db.run("CREATE TRIGGER fail BEFORE UPDATE ON events WHEN OLD.id = 5 BEGIN SELECT RAISE(ABORT, 'SHOP 1'); END"));
    const before = everything();
    expect(command("--data", dir, "--apply")).toEqual({ exitCode: 1, said: expect.stringMatching(/^Stopped by an unexpected SQLiteError\. Either everything was changed or nothing was\./) });
    expect(everything()).toBe(before);
    expect(existsSync(undoFile())).toBe(true);

    using(paths.timeline, (db) => db.run("DROP TRIGGER fail"));
    expect(await withTimeline((db) => importAmexData(db, statement(NEWER), String(source().account)))).toBe(1);
    using(paths.appState, (db) => {
      db.run("UPDATE inbox_sources SET config = json_set(config, '$.local', 'elsewhere') WHERE name = 'cards'");
      db.run("INSERT INTO sync_log (source) VALUES ('amex')");
    });
    const later = everything();
    expect(moveToBank(dir, "apply").join()).toContain("Events: 7. Inbox sources: 1. Records of past imports: 2.");
    expect(source()).toMatchObject({ parser: "bank", local: "elsewhere" });
    moveToBank(dir, "undo");
    expect(everything()).toBe(later);
  });
});

describe("nothing is written when", () => {
  const change = (sql: string) => using(paths.timeline, (db) => db.run(sql));
  const inApp = (sql: string) => using(paths.appState, (db) => db.run(sql));
  test.each([
    ["an amount was edited", () => change("UPDATE events SET title = replace(title, '£', '£9') WHERE id = 3"), /amount, currency or description: 1 \(event 3\)/],
    ["a description was edited", () => change("UPDATE events SET title = title || 'X' WHERE id = 3"), /amount, currency or description: 1 \(event 3\)/],
    ["an address was edited", () => change("UPDATE events SET location_name = 'elsewhere' WHERE id IN (3, 4)"), /address: 2 \(event 3, 4\)/],
    ["a day was edited", () => change("UPDATE events SET timestamp = '2026-01-02T00:00:00Z' WHERE id = 3"), /day: 1 \(event 3\)/],
    ["a type was edited", () => change("UPDATE events SET type = 'transaction' WHERE id = 3"), /type: 1 \(event 3\)/],
    ["a category was edited", () => change("UPDATE events SET tags = '[]' WHERE id = 3"), /category: 1 \(event 3\)/],
    ["notes were added to the text", () => change("UPDATE events SET content = content || ' — DOLL' WHERE content LIKE '%DOLLAR%'"), /searchable text: 1 \(event \d+\)/],
    ["an ID isn't the row's", () => change("UPDATE events SET source_id = 'other' WHERE id = 3"), /ID: 1 \(event 3\)/],
    ["an original row is damaged", () => change("UPDATE events SET raw_data = '{\"Description\": 1}' WHERE id = 3"), /original row: 1 \(event 3\)/],
    ["a row has other columns", () => change("UPDATE events SET raw_data = json_remove(raw_data, '$.Country') WHERE id = 3"), /columns unlike the first event's: 1 \(event 3\)/],
    ["a row's date can't be read", () => change("UPDATE events SET raw_data = json_set(raw_data, '$.Date', '45/01/2026') WHERE id = 3"), /can't read: 1 \(event 3\)/],
    ["an event is in another account", () => change("UPDATE events SET source_account = 'second' WHERE id = 3"), /another account than the inbox source: 1 \(event 3\)/],
    ["the account's transactions are in the bank import too", () => change("UPDATE events SET source = 'bank', source_account = 'private-account' WHERE id = 1"), /already has the name or the transactions/],
    ["a bank account already has the name", () => inApp("UPDATE inbox_sources SET config = json_set(config, '$.accountName', 'american express') WHERE name = 'bank'"), /already has the name/],
    ["the account's own transactions are in a bank account of another name", () => {
      moveToBank(dir, "apply");
      const { statement: settings } = source();
      moveToBank(dir, "undo");
      return withTimeline((db) => importStatement(db, statement(ROWS), "bank", settings, "UTC"));
    }, /already has the name or the transactions/],
    ["there is no inbox source", () => inApp("DELETE FROM inbox_sources WHERE name = 'cards'"), /there are 0/],
    ["there are two", () => inApp("INSERT INTO inbox_sources (name, config) SELECT 'more', config FROM inbox_sources WHERE name = 'cards'"), /there are 2/],
  ] as [string, () => unknown, RegExp][])("%s", async (_, spoil, why) => {
    await spoil();
    const before = everything();
    const said = refusal();
    expect(said).toMatch(why);
    expect(said).toEndWith("\nNothing was changed. Release the hold, and report this with any event IDs.");
    expect(said).not.toMatch(PRIVATE);
    expect(everything()).toBe(before);
    expect(existsSync(undoFile())).toBe(false);
  });

  test("another program has either database open, even if it does nothing", () => {
    const check = () => command("--data", dir, "--apply");
    for (const path of Object.values(paths)) {
      using(path, (db) => {
        db.query("SELECT count(*) FROM sqlite_schema").get();
        expect(check()).toEqual({ exitCode: 1, said: expect.stringContaining("Stop the service") });
      });
    }
    expect(existsSync(undoFile())).toBe(false);
    expect(check()).toEqual({ exitCode: 0, said: expect.stringContaining("Moved.") });
  });

  test("there is no room for the originals", () => {
    const before = everything();
    // A file may only grow to a few kilobytes, which cuts the originals short.
    const said = Bun.spawnSync(["bash", "-c", 'ulimit -f 4; exec "$@"', "bash", ...SCRIPT, "--data", dir, "--apply"], { env: process.env });
    expect([said.exitCode, said.stderr.toString()]).toEqual([1, expect.stringContaining("The originals couldn't be saved")]);
    expect(everything()).toBe(before);
    expect(existsSync(undoFile())).toBe(false);
  });

  test("the folder can't be written", () => {
    chmodSync(dir, 0o500);
    try {
      expect(command("--data", dir, "--apply")).toEqual({ exitCode: 1, said: expect.stringContaining("can't be opened for writing") });
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  test.each([
    ["a later file has been imported", () => change("INSERT INTO events (source, source_id, source_account, type, title, raw_data) VALUES ('bank', 'id:later', 'private-account', 'transaction', 'A later one', '{}')"), /imported since .*1 \(event \d+\)/],
    ["an event has changed", () => change("UPDATE events SET title = 'edited' WHERE id = 3"), /have changed since .*1 \(event 3\)/],
    ["an event is gone", () => change("DELETE FROM events WHERE id = 3"), /have changed since .*1 \(event 3\)/],
    ["the inbox source is gone", () => inApp("DELETE FROM inbox_sources WHERE name = 'cards'"), /inbox source has been removed/],
    ["its folder has changed", () => inApp("UPDATE inbox_sources SET config = json_set(config, '$.local', 'elsewhere') WHERE name = 'cards'"), /other settings/],
    ["its patterns have changed", () => inApp("UPDATE inbox_sources SET config = json_set(config, '$.patterns', json('[\"*\"]')) WHERE name = 'cards'"), /other settings/],
    ["it has been turned off", () => inApp("UPDATE inbox_sources SET config = json_set(config, '$.enabled', json('false')) WHERE name = 'cards'"), /other settings/],
    ["a record of an import has changed", () => inApp("UPDATE sync_log SET source = 'spotify' WHERE id = 1"), /records of past imports/],
    ["a record of an import is another one now", () => inApp("UPDATE sync_log SET started_at = '2026-02-02 00:00:00' WHERE id = 1"), /records of past imports/],
    ["a record of an import is gone", () => inApp("DELETE FROM sync_log WHERE id = 1"), /records of past imports/],
    ["the originals were edited", () => writeFileSync(undoFile(), readFileSync(undoFile(), "utf8").replace("SHOP 1", "SHOP 7")), /is damaged/],
    ["the originals were cut short", () => writeFileSync(undoFile(), readFileSync(undoFile(), "utf8").slice(0, 500)), /is damaged/],
    ["there are no originals", () => rmSync(undoFile()), /nothing to undo/],
  ] as [string, () => unknown, RegExp][])("undoing after %s", (_, spoil, why) => {
    moveToBank(dir, "apply");
    spoil();
    const before = everything();
    const said = refusal("undo");
    expect(said).toMatch(why);
    expect(said).not.toMatch(PRIVATE);
    expect(everything()).toBe(before);
  });

  test.each([
    ["timeline.db", () => paths.timeline, "undo", true], ["timeline.db", () => paths.timeline, "apply", true],
    ["app-state.db", () => paths.appState, "undo", true], ["app-state.db", () => paths.appState, "apply", true], ["app-state.db", () => paths.appState, "check", false],
  ] as [string, () => string, Mode, boolean][])("only %s has been put back from before the move, on %s%s", (_, path, mode, hasOriginals) => {
    const earlier = readFileSync(path());
    moveToBank(dir, "apply");
    writeFileSync(path(), earlier);
    if (!hasOriginals) rmSync(undoFile());
    const before = everything();
    const said = refusal(mode);
    expect(said).toMatch(/don't belong together|there are 0|has other settings/);
    expect(said).not.toMatch(PRIVATE);
    expect(everything()).toBe(before);
    expect(existsSync(undoFile())).toBe(hasOriginals);
  });

  test("the SQLite library keeps a full WAL, which would split the commit", () => {
    const { run } = Database.prototype;
    // As a library that never clears a WAL: SQLite then goes on using it after "delete".
    const spy = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
      const result = run.call(this, sql, ...rest);
      if (sql.startsWith("ATTACH")) for (const name of ["main", "app"]) this.fileControl(name, constants.SQLITE_FCNTL_PERSIST_WAL, 1);
      return result;
    });
    // Something for the WAL to hold.
    const db = open(paths.timeline);
    db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1);
    db.run("UPDATE events SET title = 'Another note' WHERE source = 'manual'");
    db.close(true);
    expect(statSync(`${paths.timeline}-wal`).size).toBeGreaterThan(0);
    try {
      expect(refusal("apply")).toContain("This SQLite library can't change both databases together.");
    } finally {
      spy.mockRestore();
    }
    expect(source().parser).toBe("amex");
    expect(rows(paths.timeline, "SELECT DISTINCT source FROM events ORDER BY 1")).toEqual([{ source: "amex" }, { source: "manual" }]);
  });

  test("a database is a link to another folder's", () => {
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    for (const [name, path] of [["timeline.db", paths.timeline], ["app-state.db", paths.appState]] as const) {
      renameSync(path, join(elsewhere, name));
      symlinkSync(join(elsewhere, name), path);
      expect(refusal("apply")).toStartWith(`${name} is a link`);
      rmSync(path);
      renameSync(join(elsewhere, name), path);
    }
    expect(moveToBank(dir, "apply").at(-1)).toContain("Moved.");
  });

  test("the originals of an earlier move would be replaced", async () => {
    moveToBank(dir, "apply");
    const originals = readFileSync(undoFile(), "utf8");
    inApp(`UPDATE inbox_sources SET config = json_set(config, '$.accountName', 'Travel card') WHERE name = 'cards'`);
    using(paths.appState, (db) => db.run("INSERT INTO inbox_sources (name, config) VALUES ('second', ?)", [JSON.stringify({ ...SOURCE, account: "second" })]));
    await withTimeline((db) => importAmexData(db, statement([purchase(20, 3, "9.99")]), "second"));
    expect(refusal("apply")).toContain("originals of an earlier move");
    expect(readFileSync(undoFile(), "utf8")).toBe(originals);
  });
});

test("a check leaves nothing beside the databases, even after a stopped run", () => {
  const beside = () => readdirSync(dir).filter((name) => /-(wal|journal)$/.test(name));
  // The service's last connection to it only reads, so its WAL is left behind.
  const embeddings = join(dir, "embeddings.db");
  using(embeddings, (db) => {
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE vectors (x)");
    const reader = new Database(embeddings, { readonly: true });
    reader.query("SELECT 1 FROM vectors").all();
    db.run("INSERT INTO vectors VALUES (1)");
    db.close(true);
    reader.close(true);
  });
  expect(beside()).toContain("embeddings.db-wal");
  killedAt("UPDATE app.sync_log", "apply");
  expect(beside()).toContain("timeline.db-journal");
  moveToBank(dir, "check");
  expect(beside()).toEqual([]);
  expect(rows(embeddings, "SELECT x FROM vectors")).toEqual([{ x: 1 }]);
});

test("an account renamed in Sync can still be undone", () => {
  const before = everything();
  moveToBank(dir, "apply");
  using(paths.appState, (db) => db.run("UPDATE inbox_sources SET config = json_set(config, '$.accountName', 'Travel card', '$.enabled', json('true')), updated_at = 'later' WHERE name = 'cards'"));
  moveToBank(dir, "undo");
  expect(everything()).toBe(before);
});

test("the originals are never written into a file or link that is already there", () => {
  const other = join(dir, "other");
  for (const leave of [() => symlinkSync(other, `${undoFile()}.tmp`), () => writeFileSync(`${undoFile()}.tmp`, "", { mode: 0o644 })]) {
    writeFileSync(other, "unrelated");
    leave();
    moveToBank(dir, "apply");
    expect(readFileSync(other, "utf8")).toBe("unrelated");
    expect(lstatSync(undoFile()).isSymbolicLink()).toBe(false);
    expect(statSync(undoFile()).mode & 0o777).toBe(0o600);
    moveToBank(dir, "undo");
  }
});

test("the source list follows, both ways", async () => {
  const listed = () => withTimeline(async (db) => [...new Set((await getStats(wrapDatabase(db), db)).sources.map(({ source }) => source))].sort());
  expect(await listed()).toEqual(["amex", "manual"]);
  moveToBank(dir, "apply");
  expect(await listed()).toEqual(["bank", "manual"]);
  moveToBank(dir, "undo");
  expect(await listed()).toEqual(["amex", "manual"]);
});

test("dates stored before they had a time get it", () => {
  using(paths.timeline, (db) => db.run("UPDATE events SET timestamp = substr(timestamp, 1, 10) WHERE id = 3"));
  expect(moveToBank(dir, "apply").join("\n")).toContain("Dates that had no time and get midnight: 1.");
  expect(rows(paths.timeline, "SELECT timestamp FROM events WHERE id = 3")).toEqual([{ timestamp: "2026-01-15T00:00:00Z" }]);
});

test("the command never guesses the folder", () => {
  for (const args of [[], ["--apply"]]) expect(command(...args)).toEqual({ exitCode: 1, said: expect.stringContaining("never guessed") });
  for (const args of [["--dat", dir], [dir]]) expect(command(...args)).toEqual({ exitCode: 1, said: "Use --data <folder>, then --apply or --undo.\n" });
  expect(command("--data", join(dir, "private-account"))).toEqual({ exitCode: 1, said: "There is no timeline.db in that folder.\n" });
  expect(command("--data", dir)).toEqual({ exitCode: 0, said: expect.stringContaining("Dry run") });
});
