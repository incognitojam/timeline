/** Checks a statement's amounts against its running balance, whatever order its rows are in. */

export interface BalanceRow {
  amount: number;
  balance: number | null;
  currency: string;
}

interface Step<Row> {
  row: Row;
  before: number;
  after: number;
}

export interface BalanceResult<Row> {
  /** Balances compared; one alone proves nothing. */
  checked: number;
  breaks: number;
  /** The first row whose balance doesn't follow from the one before it. */
  first: { row: Row; expected: number; found: number } | null;
}

/** Every stated balance as a step from the balance before it. Rows without one count towards the next. */
function steps<Row extends BalanceRow>(rows: readonly Row[], direction: 1 | -1): Step<Row>[] {
  const result: Step<Row>[] = [];
  let moved = 0;
  for (const row of rows) {
    moved += direction * row.amount;
    if (row.balance === null) continue;
    result.push({ row, before: row.balance - moved, after: row.balance });
    moved = 0;
  }
  return result;
}

/** Numbers the runs of steps that share no balance with one another, and gives each step's. */
function runs<Row>(chain: readonly Step<Row>[]): number[] {
  const parents = new Map<number, number>();
  const root = (balance: number) => {
    let at = balance;
    for (let next = parents.get(at) ?? at; next !== at; next = parents.get(at) ?? at) {
      parents.set(at, parents.get(next) ?? next);
      at = next;
    }
    return at;
  };
  for (const { before, after } of chain) parents.set(root(before), root(after));
  return chain.map(({ after }) => root(after));
}

/**
 * Pairs each step's starting balance with another step's ending balance, and
 * returns the steps left over. Only the oldest transaction should be, so any
 * more are breaks. Pairing rather than walking the rows allows a bank to list a
 * day in any order; the step just before is tried first, to place a break well.
 */
function unpaired<Row>(chain: readonly Step<Row>[]): number[] {
  const ends = new Map<number, number>();
  for (const { after } of chain) ends.set(after, (ends.get(after) ?? 0) + 1);
  const use = (balance: number) => {
    const available = ends.get(balance) ?? 0;
    if (available > 0) ends.set(balance, available - 1);
    return available > 0;
  };
  const apart = chain.flatMap((step, index) => index > 0 && chain[index - 1]?.after === step.before && use(step.before) ? [] : [index]);
  const starts = apart.filter((index) => !use(chain[index]?.before ?? Number.NaN));
  // A run that ends where it began leaves nothing over, yet is still apart from the rest.
  const run = runs(chain);
  const begun = new Set(starts.map((index) => run[index]));
  run.forEach((id, index) => {
    if (begun.has(id)) return;
    begun.add(id);
    starts.push(index);
  });
  return starts.sort((a, b) => a - b);
}

/** Whether rows are listed newest first, going by the balance alone, since it also tells within a day. Null when it fits both ways. */
function newestFirst<Row extends BalanceRow>(rows: readonly Row[], direction: 1 | -1): boolean | null {
  const asListed = steps(rows, direction);
  const reversed = steps([...rows].reverse(), direction);
  const broken = unpaired(asListed).length - unpaired(reversed).length;
  const joined = (chain: readonly Step<Row>[]) => chain.filter((step, index) => index > 0 && chain[index - 1]?.after === step.before).length;
  const difference = broken || joined(reversed) - joined(asListed);
  return difference === 0 ? null : difference > 0;
}

/** The rows in the order they happened. */
const oldestFirst = <Row extends BalanceRow>(rows: readonly Row[], direction: 1 | -1, usual = false): readonly Row[] =>
  newestFirst(rows, direction) ?? usual ? [...rows].reverse() : rows;

function byCurrency<Row extends BalanceRow>(rows: readonly Row[]): Row[][] {
  return [...new Set(rows.map((row) => row.currency))].map((currency) => rows.filter((row) => row.currency === currency));
}

/** `owed` balances rise when money goes out. Each currency keeps its own balance. */
export function checkBalance<Row extends BalanceRow>(rows: readonly Row[], owed: boolean): BalanceResult<Row> {
  const total: BalanceResult<Row> = { checked: 0, breaks: 0, first: null };
  for (const own of byCurrency(rows)) {
    const direction = owed ? -1 : 1;
    const chain = steps(oldestFirst(own, direction), direction);
    const apart = unpaired(chain);
    total.checked += chain.length;
    total.breaks += Math.max(0, apart.length - 1);
    // The first left over is where the statement starts.
    const index = apart[1] ?? 0;
    const [previous, step] = [chain[index - 1], chain[index]];
    if (previous && step) total.first ??= { row: step.row, expected: previous.after + step.after - step.before, found: step.after };
  }
  return total;
}

/**
 * Where files that each add up leave a hole between them: the balance moved
 * after one ended and before the next began. The rows are each file's own, with
 * any that repeat another file's left out.
 */
export function findGaps<Row extends BalanceRow & { day: string }>(files: readonly (readonly Row[])[], owed: boolean): { after: string; before: string }[] {
  const gaps: { after: string; before: string }[] = [];
  const direction = owed ? -1 : 1;
  for (const currency of new Set(files.flat().map((row) => row.currency))) {
    const own = files.map((rows) => rows.filter((row) => row.currency === currency));
    // A file with one balance fits both ways, so it is taken to be listed as the others are.
    const usual = own.map((rows) => newestFirst(rows, direction)).find((way) => way !== null) ?? false;
    const ordered = own
      .map((rows) => oldestFirst(rows, direction, usual))
      .filter((rows) => rows.length > 0)
      .sort(([a], [b]) => (a?.day ?? "").localeCompare(b?.day ?? ""))
      .flat()
      .sort((a, b) => a.day.localeCompare(b.day));
    const chain = steps(ordered, direction);
    for (const index of unpaired(chain).slice(1)) {
      const [previous, step] = [chain[index - 1], chain[index]];
      if (previous && step) gaps.push({ after: previous.row.day, before: step.row.day });
    }
  }
  return gaps.sort((a, b) => a.after.localeCompare(b.after));
}

/** Which way the balance moves with the amounts: "+" together, "-" opposite, null when neither fits. Each file has its own run of balances. */
export function balanceDirection(files: readonly (readonly BalanceRow[])[]): "+" | "-" | null {
  const total = (owed: boolean) => files.map((rows) => checkBalance(rows, owed)).reduce((sum, { checked, breaks }) => ({ checked: sum.checked + checked, breaks: sum.breaks + breaks }), { checked: 0, breaks: 0 });
  const [together, opposite] = [total(false), total(true)];
  if (together.checked < 2 || together.breaks === opposite.breaks) return null;
  const best = together.breaks < opposite.breaks ? together : opposite;
  if (best.breaks > together.checked * 0.2) return null;
  return best === together ? "+" : "-";
}
