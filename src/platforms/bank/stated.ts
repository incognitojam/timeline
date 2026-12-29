/** Checks what was read from a PDF statement against the figures it prints about itself. */

import type { StatementReading, StatementTransaction } from "./read";
import type { StatedAmounts, StatedFigure, StatementLayout } from "./shared/statement";
import { parseStatementAmount } from "./values";

export interface StatedCheck {
  /** Printed figures the reading agrees with, leaving out totals of nothing. */
  agreed: number;
  /** Printed figures, or balances that follow from the amounts, leave no transaction that nothing else agrees with. */
  confirmed: boolean;
  /** Every row has a balance and they all follow, so a total that differs is the statement's own doing and not a missing row. */
  balancesAgree: boolean;
  /** In ten-thousandths. `balance` is how far the balance moved; `opening` and `closing` are balances. */
  differences: { figure: StatedFigure; says: number; read: number }[];
}

/** The balances before the first and after the last transaction, whichever way they are listed, where they are printed. */
function endsOf(rows: readonly StatementTransaction[], owed: boolean | null): { opening: number[]; closing: number[] } {
  const ways = owed === null ? [1, -1] : [owed ? -1 : 1];
  const ends = ways.flatMap((way) => [rows[0], rows.at(-1)].flatMap((row) => row && row.balance !== null ? [{ after: row.balance, before: row.balance - row.amount * way }] : []));
  return { opening: ends.map(({ before }) => before), closing: ends.map(({ after }) => after) };
}

/** An opening or closing balance printed without the other can still be held against the balance at that end of the table. */
function wrongEnds(rows: readonly StatementTransaction[], owed: boolean | null, printed: Record<"opening" | "closing", readonly number[]>): StatedCheck["differences"] {
  const ends = endsOf(rows, owed);
  return (["opening", "closing"] as const).flatMap((figure) => {
    const read = ends[figure].at(figure === "opening" ? 0 : -1);
    const wrong = printed[figure].find((says) => !ends[figure].includes(says));
    return read === undefined || wrong === undefined ? [] : [{ figure, says: wrong, read }];
  });
}

/** Whether every row is between two balances, printed beside the rows or as the opening and closing one, that it explains. */
function betweenBalances(rows: readonly StatementTransaction[], way: 1 | -1, openings: readonly number[], closings: readonly number[]): boolean {
  const from = rows.findIndex(({ balance }) => balance !== null);
  const to = rows.reduce((found, { balance }, index) => (balance === null ? found : index), -1);
  const [first, last] = [rows[from]?.balance ?? null, rows[to]?.balance ?? null];
  if (first === null || last === null) return false;
  const moved = (some: readonly StatementTransaction[]) => some.reduce((total, { amount }) => total + amount * way, 0);
  return (from === 0 || openings.includes(first - moved(rows.slice(0, from + 1)))) && (to === rows.length - 1 || closings.includes(last + moved(rows.slice(to + 1))));
}

export function checkStated(reading: StatementReading, file: number, stated: StatedAmounts): StatedCheck {
  const rows = reading.settled.filter((row) => row.file === file).map(({ transaction }) => transaction);
  const parse = (texts: readonly string[]) => [...new Set(texts.flatMap((text) => parseStatementAmount(text, reading.layout.decimal ?? ".")?.units ?? []))];
  const sum = (sign: 1 | -1) => rows.reduce((total, { amount }) => total + (amount * sign > 0 ? Math.abs(amount) : 0), 0);
  const [moneyIn, moneyOut] = [sum(1), sum(-1)];
  // Until something shows whether the balance is owed, it can have moved either way.
  const { balanceOwed: owed } = reading.layout;
  const change = (moneyIn - moneyOut) * (owed ? -1 : 1);
  const balances = rows.filter(({ balance }) => balance !== null).length;
  const follow = reading.balance.status === "ok" && balances > 1;
  const check: StatedCheck = { agreed: 0, confirmed: false, balancesAgree: false, differences: [] };
  /** Every figure printed has to agree: two that contradict each other can't both be right. */
  const compare = (figure: StatedFigure, printed: readonly number[], read: number) => {
    const agrees = printed.includes(read);
    if (agrees && read !== 0) check.agreed++;
    const wrong = printed.find((says) => says !== read);
    if (wrong !== undefined) check.differences.push({ figure, says: wrong, read });
    return agrees;
  };
  const inAgrees = compare("in", parse(stated.moneyIn.map((text) => text.replace(/^[-+]/, ""))).map(Math.abs), moneyIn);
  const outAgrees = compare("out", parse(stated.moneyOut).map(Math.abs), moneyOut);
  // A total says nothing about money that went the other way.
  check.confirmed = check.agreed > 0 && (inAgrees || moneyIn === 0) && (outAgrees || moneyOut === 0);
  const [openings, closings] = [parse(stated.opening), parse(stated.closing)];
  const [opening, closing] = [openings[0], closings[0]];
  if (opening !== undefined && closing !== undefined) {
    const changes = [...closings.map((end) => end - opening), ...openings.map((start) => closing - start)];
    const moved = compare("balance", changes, owed === null && changes.includes(-change) ? -change : change);
    check.confirmed ||= moved && change !== 0;
  } else check.differences.push(...wrongEnds(rows, owed, { opening: openings, closing: closings }));
  check.confirmed ||= follow && betweenBalances(rows, owed ? -1 : 1, openings, closings);
  check.balancesAgree = follow && balances === rows.length && !reading.rejected.some((row) => row.file === file) && check.differences.every(({ figure }) => figure === "in" || figure === "out");
  return check;
}

/** Lets a statement's own totals say which way its amounts go, when only one way agrees with them. */
export function settleSign(reading: StatementReading, stated: readonly (StatedAmounts | undefined)[], read: (layout: StatementLayout) => StatementReading): StatementReading {
  const [question, ...others] = reading.questions;
  if (question?.id !== "sign" || others.length > 0 || !stated.some(Boolean)) return reading;
  const fits = question.options.map(({ layout }) => read(layout)).filter((option) => {
    const checks = stated.flatMap((figures, file) => figures ? [checkStated(option, file, figures)] : []);
    return option.questions.length === 0 && checks.some(({ agreed }) => agreed > 0) && checks.every(({ differences }) => differences.length === 0);
  });
  return fits.length === 1 && fits[0] ? fits[0] : reading;
}
