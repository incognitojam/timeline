/**
 * Decides which transactions in a file an account already has.
 *
 * A transaction ID settles it when the bank gives one that behaves like an ID.
 * Otherwise two transactions are the same when their day, amount, currency and
 * description agree, and their times when both have one, counted rather than
 * just looked up: a file with two identical purchases matches at most two
 * stored ones, so a second real purchase is kept.
 *
 * A description the bank hid or left out says nothing, so it can't tell two
 * transactions apart or show they're the same. It matches any description on
 * the same day and amount, unless both rows have a balance and they differ.
 *
 * A bank can word the same transaction differently in two kinds of export. When
 * the balance after it is the same too, so is the transaction, as long as the
 * file does this throughout and neither row's words are in the other file for
 * that day and amount. A lone one can be another purchase, made after a refund
 * brought the balance back, so it is added and the preview warns of it.
 *
 * Rows with the same words and different balances are one transaction only when
 * two files list the same day in another order.
 */

import { createHash } from "node:crypto";
import type { StatementTransaction } from "./read";
import { HIDDEN_DESCRIPTION, NO_DESCRIPTION } from "./values";

export interface Stored {
  eventId: number;
  transaction: StatementTransaction;
}

const moneyKey = (transaction: StatementTransaction) => JSON.stringify([transaction.day, transaction.amount, transaction.currency]);
const contentKey = (transaction: StatementTransaction) =>
  JSON.stringify([transaction.day, transaction.amount, transaction.currency, transaction.description.toLowerCase()]);

const undescribed = ({ description }: StatementTransaction) => description === HIDDEN_DESCRIPTION || description === NO_DESCRIPTION;

const timesAllow = (a: StatementTransaction, b: StatementTransaction) => !a.time || !b.time || a.time === b.time;

/** Whether two rows with the same day and amount can be one transaction. Different balances only count when a description says nothing. `reworded` is when a balance can stand in for the words. */
function canBeSame(a: StatementTransaction, b: StatementTransaction, reworded: boolean): boolean {
  if (!timesAllow(a, b)) return false;
  if (reworded && a.balance !== null && a.balance === b.balance) return true;
  if (!undescribed(a) && !undescribed(b)) return contentKey(a) === contentKey(b);
  return a.balance === null || b.balance === null || a.balance === b.balance;
}

const sameMoney = (a: StatementTransaction, b: StatementTransaction) => a.amount === b.amount && a.currency === b.currency;

/**
 * Whether the bank's IDs can be believed. Some exports number their rows afresh
 * each time, or make new IDs, which would match the wrong transactions or none.
 */
function idsBehave(incoming: readonly StatementTransaction[], stored: readonly Stored[]): boolean {
  const ids = incoming.flatMap((transaction) => transaction.id ?? []);
  if (ids.length === 0 || new Set(ids).size !== ids.length) return false;
  const byId = new Map(stored.flatMap((item) => item.transaction.id ? [[item.transaction.id, item.transaction] as const] : []));
  const contents = new Map<string, Set<string | null>>();
  for (const { transaction } of stored) {
    if (!transaction.id) continue;
    const key = contentKey(transaction);
    contents.set(key, (contents.get(key) ?? new Set()).add(transaction.time));
  }
  const known = (transaction: StatementTransaction) => {
    const times = contents.get(contentKey(transaction));
    return times !== undefined && (transaction.time === null || times.has(null) || times.has(transaction.time));
  };
  let [same, reused, sameUnderAnotherId] = [0, 0, 0];
  for (const transaction of incoming) {
    const match = transaction.id ? byId.get(transaction.id) : undefined;
    if (match && !sameMoney(match, transaction)) return false;
    if (match?.day === transaction.day && timesAllow(match, transaction)) same++;
    else {
      if (match) reused++;
      if (transaction.id && known(transaction)) sameUnderAnotherId++;
    }
  }
  return same >= sameUnderAnotherId || (reused === 0 && sameUnderAnotherId < 2);
}

export interface Matches {
  /** For each incoming transaction, the stored event it is, or null when it's new. */
  eventIds: (number | null)[];
  idsTrusted: boolean;
}

interface Pass {
  key: (transaction: StatementTransaction) => string;
  /** The incoming and the stored rows the pass is for, so that neither is compared with a long list it can't match. */
  from?: (transaction: StatementTransaction) => boolean;
  to?: (transaction: StatementTransaction) => boolean;
}

const timed = ({ time }: StatementTransaction) => time !== null;
const untimed = ({ time }: StatementTransaction) => time === null;
const described = (transaction: StatementTransaction) => !undescribed(transaction);

const balanced = ({ balance }: StatementTransaction) => balance !== null;

const dayOf = ({ day, currency }: StatementTransaction) => `${day} ${currency}`;

function byDay(rows: readonly StatementTransaction[]): Map<string, StatementTransaction[]> {
  const days = new Map<string, StatementTransaction[]>();
  for (const row of rows) {
    const day = days.get(dayOf(row));
    if (day) day.push(row);
    else days.set(dayOf(row), [row]);
  }
  return days;
}

/**
 * The balances a day begins and ends with: those that more rows lead to than go
 * on from, or fewer. The order of the rows doesn't change them. `way` is -1 for a
 * balance that is owed.
 */
function dayEnds(rows: readonly StatementTransaction[], way: 1 | -1): string {
  const levels = new Map<number, number>();
  const add = (level: number, change: number) => levels.set(level, (levels.get(level) ?? 0) + change);
  for (const { amount, balance } of rows) {
    add(balance ?? 0, 1);
    add((balance ?? 0) - amount * way, -1);
  }
  return JSON.stringify([...levels].filter(([, times]) => times !== 0).sort(([a], [b]) => a - b));
}

/**
 * The days that two files give the same amounts for, and the same balances at
 * each end, so that only the order can differ. Nothing shows that for a day with
 * a balance missing, or one that ends where it began.
 */
function sameDays(incoming: readonly StatementTransaction[], stored: readonly StatementTransaction[]): Set<string> {
  const known = byDay(stored);
  const amounts = (rows: readonly StatementTransaction[]) => rows.map(({ amount }) => amount).sort((a, b) => a - b).join(" ");
  return new Set([...byDay(incoming)].flatMap(([key, day]) => {
    const other = known.get(key) ?? [];
    if (other.length !== day.length || amounts(other) !== amounts(day) || ![...day, ...other].every(balanced)) return [];
    return ([1, -1] as const).some((way) => dayEnds(day, way) === dayEnds(other, way) && dayEnds(day, way) !== "[]") ? [key] : [];
  }));
}

const byBalance = (row: StatementTransaction) => `${moneyKey(row)} ${row.balance}`;

/** Pairs rows with the same key and time, then those where one has no time. Two different times are never compared. */
const byTime = (key: Pass["key"], from: Pass["from"] = () => true, to: Pass["to"] = () => true): readonly Pass[] => [
  { key: (row) => `${key(row)} ${row.time}`, from, to },
  { key, from: (row) => timed(row) && from(row), to: (row) => untimed(row) && to(row) },
  { key, from: (row) => untimed(row) && from(row), to },
];

/** How rows are paired, surest first. The same words come before the same balance only for a row that has no balance to say otherwise. */
const passes = (reworded: boolean): readonly Pass[] => [
  ...byTime((row) => `${contentKey(row)} ${row.balance}`),
  ...byTime(contentKey, (row) => described(row) && !balanced(row)),
  ...byTime(byBalance, (row) => balanced(row) && described(row), undescribed),
  ...byTime(byBalance, (row) => balanced(row) && undescribed(row)),
  ...(reworded ? byTime(byBalance, balanced) : []),
  ...byTime(contentKey),
  { key: (row) => `${moneyKey(row)} ${row.time}`, from: described, to: undescribed },
  { key: (row) => `${moneyKey(row)} ${row.time}`, from: undescribed },
  { key: moneyKey, from: described, to: undescribed },
  { key: moneyKey, from: undescribed },
];

/** More rows than this with one day and amount, stored and incoming, aren't rearranged, which would be slow. */
const MOST_REARRANGED = 100;

/**
 * Finds room for the incoming rows the passes left out. A row that could be any
 * of several may have taken the only one that suits another, so rows move until
 * as many as possible are paired. `free` are the stored rows that may move.
 */
function rearrange(
  incoming: readonly StatementTransaction[],
  free: readonly Stored[],
  allowed: (transaction: StatementTransaction, item: Stored) => boolean,
  eventIds: (number | null)[],
  take: (index: number, item: Stored) => void,
): void {
  const groups = new Map<string, { size: number; stored: Stored[] }>();
  const groupOf = (transaction: StatementTransaction) => {
    const group = groups.get(moneyKey(transaction)) ?? { size: 0, stored: [] };
    groups.set(moneyKey(transaction), group);
    group.size++;
    return group;
  };
  for (const item of free) groupOf(item.transaction).stored.push(item);
  const rows = incoming.map((transaction) => ({ transaction, group: groupOf(transaction) }));
  const holders = new Map(eventIds.flatMap((eventId, index) => eventId === null ? [] : [[eventId, index] as const]));
  const place = (index: number, seen: Set<Stored>): boolean => {
    const row = rows[index];
    return row !== undefined && row.group.size <= MOST_REARRANGED && row.group.stored.some((item) => {
      if (seen.has(item) || !allowed(row.transaction, item)) return false;
      seen.add(item);
      const holder = holders.get(item.eventId);
      if (holder !== undefined && !place(holder, seen)) return false;
      holders.set(item.eventId, index);
      take(index, item);
      return true;
    });
  };
  eventIds.forEach((eventId, index) => {
    if (eventId === null) place(index, new Set());
  });
}

export function matchTransactions(incoming: readonly StatementTransaction[], stored: readonly Stored[]): Matches {
  const matches = pair(incoming, stored, true);
  const byId = new Map(stored.map((item) => [item.eventId, item.transaction]));
  let [alike, reworded] = [0, 0];
  matches.eventIds.forEach((eventId, index) => {
    const [a, b] = [incoming[index], eventId === null ? undefined : byId.get(eventId)];
    if (!a || !b || undescribed(a) || undescribed(b)) return;
    if (contentKey(a) === contentKey(b)) alike++;
    else if (!(matches.idsTrusted && a.id && a.id === b.id)) reworded++;
  });
  return reworded === 0 || (reworded >= 2 && reworded >= (alike + reworded) * 0.2) ? matches : pair(incoming, stored, false);
}

function pair(incoming: readonly StatementTransaction[], stored: readonly Stored[], reworded: boolean): Matches {
  const idsTrusted = idsBehave(incoming, stored);
  const eventIds: (number | null)[] = incoming.map(() => null);
  const used = new Set<number>();
  const take = (index: number, item: Stored) => {
    eventIds[index] = item.eventId;
    used.add(item.eventId);
  };

  if (idsTrusted) {
    const byId = new Map(stored.flatMap((item) => item.transaction.id ? [[item.transaction.id, item] as const] : []));
    incoming.forEach((transaction, index) => {
      const item = transaction.id ? byId.get(transaction.id) : undefined;
      // A reference can be used again: the same standing order every month, for one.
      if (item && !used.has(item.eventId) && item.transaction.day === transaction.day) take(index, item);
    });
  }

  const reordered = sameDays(incoming, stored.map(({ transaction }) => transaction));
  const balancesAllow = (a: StatementTransaction, b: StatementTransaction) => !balanced(a) || !balanced(b) || a.balance === b.balance || reordered.has(dayOf(a));
  const [wordsIn, wordsStored] = [new Set(incoming.map(contentKey)), new Set(stored.map(({ transaction }) => contentKey(transaction)))];
  /** Whether two rows' words can be the same transaction's in two files. Words that the other file has too aren't reworded there. */
  const wordsAllow = (a: StatementTransaction, b: StatementTransaction) => !wordsStored.has(contentKey(a)) && !wordsIn.has(contentKey(b));
  const allowed = (transaction: StatementTransaction, item: Stored) =>
    !(idsTrusted && transaction.id && item.transaction.id && transaction.id !== item.transaction.id) &&
    canBeSame(transaction, item.transaction, reworded && wordsAllow(transaction, item.transaction)) && balancesAllow(transaction, item.transaction);
  const free = stored.filter((item) => !used.has(item.eventId));
  // Rows that give more can match less, so they choose first.
  const given = ({ time, balance }: StatementTransaction) => Number(time !== null) + Number(balance !== null);
  const order = incoming.map((transaction, index) => ({ transaction, index })).sort((a, b) => given(b.transaction) - given(a.transaction));
  for (const { key, from, to } of passes(reworded)) {
    // Last first, so taking from the end hands them out in order without shifting a long list of identical rows.
    const candidates = new Map<string, Stored[]>();
    for (const item of [...free].reverse()) {
      if (used.has(item.eventId) || (to && !to(item.transaction))) continue;
      const list = candidates.get(key(item.transaction));
      if (list) list.push(item);
      else candidates.set(key(item.transaction), [item]);
    }
    for (const { transaction, index } of order) {
      const list = eventIds[index] === null && (!from || from(transaction)) ? candidates.get(key(transaction)) ?? [] : [];
      for (let at = list.length - 1; at >= 0; at--) {
        const item = list[at];
        if (!item || !allowed(transaction, item)) continue;
        list.splice(at, 1);
        take(index, item);
        break;
      }
    }
  }
  rearrange(incoming, free, allowed, eventIds, take);
  return { eventIds, idsTrusted };
}

/**
 * What to look a row up by among those with its day and amount. `stored` rows are
 * found by any of theirs, and none by a row with another time.
 */
function likeness(row: StatementTransaction, stored: boolean) {
  const times = stored ? [row.time, "any"] : row.time === null ? ["any"] : [row.time, null];
  const balances = stored ? [row.balance, "any"] : row.balance === null ? ["any"] : [row.balance, null];
  return {
    /** Nothing but its day and amount, when its balance isn't another either. */
    money: times.flatMap((time) => balances.map((balance) => `${moneyKey(row)} ${time} ${balance}`)),
    balance: balanced(row) ? times.map((time) => `${byBalance(row)} ${time}`) : [],
    time: row.time === null ? [] : [`${moneyKey(row)} at ${row.time}`],
    words: described(row) ? times.map((time) => `${contentKey(row)} ${time}`) : [],
  };
}

/**
 * New transactions that may be stored ones, with the same day and amount. One
 * counts when nothing says it isn't a stored one that the file doesn't have, or
 * when it has the balance, time or words of one that was matched with a row that
 * doesn't. So does one that has a stored transaction's ID and amount on another
 * day, in case the bank changed which date it gives. When there are several and
 * they are a good share of what is new, all of them count, since the bank may
 * have changed its times too. Only the days both cover count, so a long file with
 * a short overlap can't hide them.
 */
export function countLookalikes(incoming: readonly StatementTransaction[], stored: readonly Stored[], matches: Matches): number {
  const matched = new Map(matches.eventIds.flatMap((eventId, index) => eventId === null ? [] : [[eventId, incoming[index]] as const]));
  const days = stored.map((item) => item.transaction.day).sort();
  const [first, last] = [days[0] ?? "", days.at(-1) ?? ""];
  const unmatched = stored.flatMap(({ eventId, transaction }) => (matched.has(eventId) ? [] : [transaction]));
  const ids = new Map(unmatched.flatMap((transaction) => (transaction.id ? [[transaction.id, transaction] as const] : [])));
  const missed = new Set(unmatched.flatMap((row) => [...likeness(row, true).balance, ...likeness(row, true).money]));
  // Two rows with IDs that can be believed are only the same when those are.
  const hasId = ({ id }: StatementTransaction) => matches.idsTrusted && Boolean(id);
  /** Whether a row that was matched could be an unmatched one instead: it has that one's balance, or none to say. */
  const couldBeMissed = (match: StatementTransaction) => likeness(match, false)[balanced(match) ? "balance" : "money"].some((key) => missed.has(key));
  const doubts = ({ eventId, transaction }: Stored): string[] => {
    const [{ money, balance, time, words }, match] = [likeness(transaction, true), matched.get(eventId)];
    if (match && hasId(transaction) && match.id === transaction.id) return [];
    const isProven = match && balanced(match) && match.balance === transaction.balance;
    if (!match || (!isProven && couldBeMissed(match))) return [...money, ...balance, ...time, ...words];
    const sameWords = contentKey(match) === contentKey(transaction);
    return [...(sameWords && match.balance === transaction.balance ? [] : balance), ...(match.time === transaction.time ? [] : time), ...(sameWords ? [] : words)];
  };
  const left = [false, true].map((identified) => {
    const counts = new Map<string, number>();
    for (const row of unmatched) if (hasId(row) === identified) counts.set(moneyKey(row), (counts.get(moneyKey(row)) ?? 0) + 1);
    return { counts, doubts: new Set(stored.filter(({ transaction }) => hasId(transaction) === identified).flatMap(doubts)) };
  });
  let [alike, doubtful, fresh] = [0, 0, 0];
  incoming.forEach((transaction, index) => {
    if (matches.eventIds[index] !== null || transaction.day < first || transaction.day > last) return;
    fresh++;
    const comparable = hasId(transaction) ? left.slice(0, 1) : left;
    const available = comparable.find(({ counts }) => (counts.get(moneyKey(transaction)) ?? 0) > 0)?.counts;
    available?.set(moneyKey(transaction), (available.get(moneyKey(transaction)) ?? 0) - 1);
    const sameId = transaction.id ? ids.get(transaction.id) : undefined;
    const isSameId = sameId !== undefined && sameMoney(sameId, transaction);
    if (available || isSameId) alike++;
    const keys = Object.values(likeness(transaction, false)).flat();
    if (isSameId || comparable.some((rows) => keys.some((key) => rows.doubts.has(key)))) doubtful++;
  });
  return alike > 1 && alike >= fresh * 0.3 ? Math.max(alike, doubtful) : doubtful;
}

/** Makes a new event's `source_id`: the bank's own ID, or a hash of the transaction and a number that keeps identical ones apart. */
export function sourceIds(taken: Set<string>, idsTrusted: boolean): (transaction: StatementTransaction) => string {
  const copies = new Map<string, number>();
  return (transaction) => {
    let sourceId = `id:${transaction.id}`;
    if (!idsTrusted || !transaction.id || taken.has(sourceId)) {
      const hash = createHash("sha256").update(contentKey(transaction)).digest("hex").slice(0, 24);
      let copy = copies.get(hash) ?? 1;
      while (taken.has(`row:${hash}:${copy}`)) copy++;
      copies.set(hash, copy + 1);
      sourceId = `row:${hash}:${copy}`;
    }
    taken.add(sourceId);
    return sourceId;
  };
}
