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

/** Whether two rows with the same day and amount can be one transaction. The balances only count when a description says nothing. */
function canBeSame(a: StatementTransaction, b: StatementTransaction): boolean {
  if (!timesAllow(a, b)) return false;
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

/** How rows are paired, surest first. */
const PASSES: readonly Pass[] = [
  { key: (row) => `${contentKey(row)} ${row.time} ${row.balance}` },
  { key: (row) => `${moneyKey(row)} ${row.balance}`, from: (row) => balanced(row) && described(row), to: undescribed },
  { key: (row) => `${moneyKey(row)} ${row.balance}`, from: (row) => balanced(row) && undescribed(row) },
  { key: (row) => `${contentKey(row)} ${row.time}` },
  { key: contentKey, from: timed, to: untimed },
  { key: contentKey, from: untimed },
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

  const allowed = (transaction: StatementTransaction, item: Stored) =>
    !(idsTrusted && transaction.id && item.transaction.id && transaction.id !== item.transaction.id) && canBeSame(transaction, item.transaction);
  const free = stored.filter((item) => !used.has(item.eventId));
  // Rows that give more can match less, so they choose first.
  const given = ({ time, balance }: StatementTransaction) => Number(time !== null) + Number(balance !== null);
  const order = incoming.map((transaction, index) => ({ transaction, index })).sort((a, b) => given(b.transaction) - given(a.transaction));
  for (const { key, from, to } of PASSES) {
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
 * New transactions that share a day and amount with a stored one nothing in
 * the file matched, under another description. A few are coincidence; many mean
 * the bank words its exports differently, or another description column was
 * chosen. One that has a stored transaction's ID and amount on another day
 * counts too, in case the bank changed which date it gives. Only the days both
 * cover count, so a long file with a short overlap can't hide them.
 */
export function countLookalikes(incoming: readonly StatementTransaction[], stored: readonly Stored[], matches: Matches): number {
  const matched = new Set(matches.eventIds);
  const days = stored.map((item) => item.transaction.day).sort();
  const [first, last] = [days[0] ?? "", days.at(-1) ?? ""];
  const left = new Map<string, number>();
  const ids = new Map(stored.flatMap(({ eventId, transaction }) => transaction.id && !matched.has(eventId) ? [[transaction.id, transaction] as const] : []));
  for (const { eventId, transaction } of stored) {
    if (!matched.has(eventId) && !(matches.idsTrusted && transaction.id)) left.set(moneyKey(transaction), (left.get(moneyKey(transaction)) ?? 0) + 1);
  }
  let alike = 0;
  let fresh = 0;
  incoming.forEach((transaction, index) => {
    if (matches.eventIds[index] !== null || transaction.day < first || transaction.day > last) return;
    fresh++;
    const available = left.get(moneyKey(transaction)) ?? 0;
    const sameId = transaction.id ? ids.get(transaction.id) : undefined;
    if (available > 0) left.set(moneyKey(transaction), available - 1);
    if (available > 0 || (sameId && sameMoney(sameId, transaction))) alike++;
  });
  return alike >= 2 && alike >= fresh * 0.3 ? alike : 0;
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
