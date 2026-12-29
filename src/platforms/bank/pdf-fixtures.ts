/** Prints made-up statements as PDFs for tests, in the ways statements are commonly laid out. */

/** A piece of text: points from the page's left edge (or its right edge, when `right`), points from its top, and its size. */
interface Print {
  x: number;
  y: number;
  text: string;
  size?: number;
  right?: boolean;
}

/** Helvetica's widths from the space to the tilde, in thousandths of its size. */
const WIDTHS = `278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584`.split(" ").map(Number);
const widthOf = (text: string, size: number) => [...text].reduce((sum, char) => sum + (WIDTHS[char.charCodeAt(0) - 32] ?? 556), 0) * size / 1000;

/** Ways a PDF can place the same text, whatever its layout, or keep it from being read. */
export interface Placing {
  locked?: boolean;
  /** Every word on its own, as many programs write them. */
  words?: boolean;
  /** How far every other page is to the right. */
  shift?: number;
  /** Text up the side of each page. */
  sideways?: string;
  /** Pages are stored on their side, and turned to be shown. */
  turned?: boolean;
}

function toWords(prints: readonly Print[]): Print[] {
  return prints.flatMap(({ x, text, size = 9, right, ...print }) => {
    let at = right ? x - widthOf(text, size) : x;
    return text.split(/( |(?<=£)(?=\d))/).flatMap((word) => {
      const left = at;
      at += widthOf(word, size);
      return word.trim() ? [{ ...print, x: left, text: word, size }] : [];
    });
  });
}

/** A page with an image and little or no text, as a scanner makes. */
export interface Scan {
  scanned: readonly Print[];
}
const PICTURE = "q 500 0 0 700 40 40 cm BI /W 1 /H 1 /CS /G /BPC 8 ID x EI Q";

/** The smallest PDF that holds this text, in a font every reader has. */
export function makePdf(pages: readonly (readonly Print[] | Scan)[], { words, shift = 0, sideways, locked, turned }: Placing = {}): Uint8Array {
  const escaped = (text: string) => [...text].map((char) => {
    const code = char.charCodeAt(0);
    return "\\()".includes(char) ? `\\${char}` : code < 127 ? char : `\\${code.toString(8)}`;
  }).join("");
  const objects = ["", "<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"];
  const kids = pages.map((printed, page) => {
    const along = page % 2 === 0 ? 0 : shift;
    const prints = "scanned" in printed ? printed.scanned : printed;
    const content = [
      ...("scanned" in printed ? [PICTURE] : []),
      ...(turned ? ["0 1 -1 0 842 0 cm"] : []),
      ...(sideways ? [`BT /F1 7 Tf 0 1 -1 0 20 300 Tm (${escaped(sideways)}) Tj ET`] : []),
      ...(words ? toWords(prints) : prints).map(({ x, y, text, size = 9, right }) =>
        `BT /F1 ${size} Tf ${((right ? x - widthOf(text, size) : x) + along).toFixed(2)} ${(842 - y).toFixed(2)} Td (${escaped(text)}) Tj ET`),
    ].join("\n");
    const id = objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`) - 1;
    return objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${turned ? "842 595] /Rotate 90" : "595 842]"} /Resources << /Font << /F1 3 0 R >> >> /Contents ${id} 0 R >>`) - 1;
  });
  objects[2] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((id) => `${id} 0 R`).join(" ")}] >>`;
  let out = "%PDF-1.4\n";
  const offsets = objects.slice(1).map((object, index) => {
    const offset = out.length;
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${objects.length} /Root 1 0 R${locked ? ` /ID [<00> <00>] /Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O <${"0".repeat(64)}> /U <${"0".repeat(64)}> >>` : ""} >>\nstartxref\n${out.length}\n%%EOF`;
  return Uint8Array.from(out, (char) => char.charCodeAt(0));
}

export interface Printed {
  /** YYYY-MM-DD. */
  day: string;
  description: string;
  /** Printed on lines of its own, where the layout has them. */
  reference?: string;
  /** Pence; money out is negative. */
  amount: number;
}

export interface PrintedAccount {
  title: string;
  opening: number;
  /** Oldest first. */
  rows: readonly Printed[];
}

export interface PrintOptions extends Placing {
  from: string;
  to: string;
  /** Lines of one description are as far apart as the rows are. */
  even?: boolean;
  newestFirst?: boolean;
  /** Leave out the totals and balances the statement gives about itself. */
  silent?: boolean;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const parts = (day: string) => { const [year = "", month = "", date = ""] = day.split("-"); return { year, month: MONTHS[Number(month) - 1] ?? "", number: month, date: String(Number(date)) }; };
const long = (day: string) => { const { year, month, date } = parts(day); return `${date} ${month} ${year}`; };
const money = (pence: number) => (Math.abs(pence) / 100).toFixed(2).replace(/\B(?=(\d{3})+\.)/g, ",");
const total = (rows: readonly Printed[], sign: 1 | -1) => rows.reduce((sum, { amount }) => sum + (amount * sign > 0 ? amount : 0), 0);
const wrap = (text: string, words: number) => (text.split(" ").join("\n").match(new RegExp(`(?:[^\\n]+\\n?){1,${words}}`, "g")) ?? []).map((line) => line.trim().replaceAll("\n", " "));

/** Lays rows out over pages, repeating the headings. */
class Pages {
  readonly pages: Print[][] = [];
  y = 0;
  constructor(private readonly title: string, private readonly headings: readonly Omit<Print, "y">[], private readonly bottom = 730) {}
  page(): Print[] {
    return this.pages.at(-1) ?? this.next();
  }
  next(): Print[] {
    const page: Print[] = [
      { x: 545, y: 40, text: "Example Bank", size: 14, right: true }, { x: 50, y: 60, text: "Alice Example" }, { x: 50, y: 71, text: "1 Example Street" }, { x: 50, y: 82, text: "Exampletown" },
      { x: 50, y: 110, text: this.title, size: 11 },
      { x: 50, y: 790, text: "Example Bank is a made-up company. Compensation covers up to £85,000.00 for each person.", size: 7 }, { x: 545, y: 805, text: `Page ${this.pages.length + 1}`, size: 7, right: true },
    ];
    this.pages.push(page);
    this.y = 135;
    return page;
  }
  head(): void {
    for (const heading of this.headings) this.page().push({ ...heading, y: this.y });
    this.y += 18;
  }
  /** Starts another page with the headings when the lines won't fit. Returns whether it did. */
  fit(height: number): boolean {
    if (this.pages.length > 0 && this.y + height <= this.bottom) return false;
    this.next();
    this.head();
    return true;
  }
  line(prints: readonly Omit<Print, "y">[], gap: number): void {
    this.page().push(...prints.map((print) => ({ ...print, y: this.y })));
    this.y += gap;
  }
}

/** What follows the table: rates and dates that aren't transactions. */
function smallPrint(pages: Pages): void {
  if (pages.y > 620) pages.next();
  pages.y += 30;
  pages.line([{ x: 50, text: "Interest rates from 1 January 2020", size: 11 }], 16);
  pages.line([{ x: 50, text: "Balance over" }, { x: 200, text: "Yearly rate" }], 12);
  pages.line([{ x: 50, text: "£1,000.00" }, { x: 200, text: "1.25%" }], 12);
  pages.line([{ x: 50, text: "£5,000.00" }, { x: 200, text: "2.50%" }], 12);
}

const summary = (pages: Pages, account: PrintedAccount, options: PrintOptions) => {
  if (options.silent) return;
  const closing = account.opening + account.rows.reduce((sum, { amount }) => sum + amount, 0);
  const signed = (pence: number) => `${pence < 0 ? "-" : ""}£${money(pence)}`;
  const boxes = [["Opening balance", signed(account.opening)], ["Money in", `£${money(total(account.rows, 1))}`], ["Money out", `£${money(total(account.rows, -1))}`], ["Closing balance", signed(closing)]] as const;
  pages.line(boxes.map(([text], index) => ({ x: 50 + index * 120, text })), 12);
  pages.line(boxes.map(([, text], index) => ({ x: 50 + index * 120, text })), 25);
};

/** Dates without a year, a type column, and descriptions that may start on the line above and end on the line below. */
export function printYearless(account: PrintedAccount, options: PrintOptions): Uint8Array {
  const pages = new Pages(`Statement for ${long(options.from)} to ${long(options.to)}`, [
    { x: 50, text: "Date" }, { x: 110, text: "Type" }, { x: 190, text: "Description" }, { x: 400, text: "In", right: true }, { x: 470, text: "Out", right: true }, { x: 545, text: "Balance", right: true },
  ]);
  pages.next();
  summary(pages, account, options);
  pages.head();
  const [line, row] = options.even ? [14, 14] : [11, 20];
  let balance = account.opening;
  for (const { day, description, reference, amount } of account.rows) {
    balance += amount;
    const { month, date } = parts(day);
    const [first = "", ...rest] = wrap(description, 3);
    const above = !options.even && rest.length > 0;
    pages.fit(line * (rest.length + 2));
    if (above) pages.line([{ x: 190, text: first }], line);
    pages.line([
      { x: 50, text: `${date} ${month.slice(0, 3)}` }, { x: 110, text: amount < 0 ? "Card" : "Transfer" }, { x: 190, text: above ? rest.join(" ") : description },
      { x: amount > 0 ? 400 : 470, text: `£${money(amount)}`, right: true }, { x: 545, text: `${balance < 0 ? "-" : ""}£${money(balance)}`, right: true },
    ], reference ? line : row);
    if (reference) pages.line([{ x: 190, text: `Reference: ${reference}` }], row);
  }
  smallPrint(pages);
  return makePdf(pages.pages, options);
}

/** The date only on a day's first row, the amount on a description's last line, and the balance only on a day's last row. */
export function printDaily(account: PrintedAccount, options: PrintOptions): Uint8Array {
  const pages = new Pages(`${long(options.from)} to ${long(options.to)}`, [
    { x: 50, text: "Date" }, { x: 110, text: "Type and details" }, { x: 390, text: "£Out", right: true }, { x: 465, text: "£In", right: true }, { x: 545, text: "£Balance", right: true },
  ], 700);
  const owed = (pence: number) => (pence < 0 ? [{ x: 545, text: money(pence), right: true }, { x: 549, text: "D" }] : [{ x: 545, text: money(pence), right: true }]);
  const short = (day: string) => { const { year, month, date } = parts(day); return `${date.padStart(2, "0")} ${month.slice(0, 3)} ${year.slice(2)}`; };
  pages.next();
  if (!options.silent) summary(pages, account, options);
  pages.head();
  let balance = account.opening;
  const carried = (text: string, day: string | null) => options.silent || pages.line([...(day ? [{ x: 50, text: short(day) }] : []), { x: 150, text }, ...owed(balance)], 11);
  carried("BALANCEBROUGHTFORWARD", options.from);
  account.rows.forEach(({ day, description, reference, amount }, index) => {
    const lines = [...wrap(description, 2), ...(reference ? [reference] : [])];
    if (pages.y + lines.length * 11 > 690) {
      carried("BALANCE CARRIED FORWARD", null);
      pages.next();
      pages.head();
      carried("BALANCE BROUGHT FORWARD", null);
    }
    balance += amount;
    lines.forEach((text, at) => {
      const last = at === lines.length - 1;
      pages.line([
        ...(at === 0 && account.rows[index - 1]?.day !== day ? [{ x: 50, text: short(day) }] : []), ...(at === 0 ? [{ x: 110, text: amount < 0 ? "DD" : "CR" }] : []), { x: 150, text },
        ...(last ? [{ x: amount < 0 ? 390 : 465, text: money(amount), right: true }] : []), ...(last && account.rows[index + 1]?.day !== day ? owed(balance) : []),
      ], 11);
    });
  });
  carried("BALANCECARRIEDFORWARD", options.to);
  smallPrint(pages);
  return makePdf(pages.pages, options);
}

/** Signed amounts with a £, the type on its own line underneath, and rows for the opening and closing balance. */
export function printSigned(account: PrintedAccount, options: PrintOptions): Uint8Array {
  const pages = new Pages(`${account.title}, ${long(options.from)} to ${long(options.to)}`, [
    { x: 50, text: "Date" }, { x: 130, text: "Transaction details" }, { x: 450, text: "Amount", right: true }, { x: 545, text: "Balance", right: true },
  ]);
  const signed = (pence: number, plus = "") => `${pence < 0 ? "-" : plus}£${money(pence)}`;
  const stated = (text: string, day: string, pence: number) => {
    if (!options.silent) pages.line([{ x: 50, text: long(day) }, { x: 130, text }, { x: 545, text: signed(pence), right: true }], 20);
  };
  pages.next();
  pages.head();
  stated("Opening balance", options.from, account.opening);
  let balance = account.opening;
  for (const { day, description, reference, amount } of account.rows) {
    balance += amount;
    pages.fit(35);
    pages.line([{ x: 50, text: long(day) }, { x: 130, text: description }, { x: 450, text: signed(amount, "+"), right: true }, { x: 545, text: signed(balance), right: true }], options.even ? 14 : 11);
    pages.line([{ x: 130, text: reference ?? (amount < 0 ? "Card payment" : "Received") }], options.even ? 14 : 20);
  }
  pages.fit(20);
  stated("Closing balance", options.to, balance);
  smallPrint(pages);
  return makePdf(pages.pages, options);
}

/** Several accounts one after another, each with its own totals: full dates, no signs on money in, and wrapped descriptions. */
export function printSeveral(accounts: readonly PrintedAccount[], options: PrintOptions): Uint8Array {
  const pages = new Pages(`${options.from.split("-").reverse().join("/")} - ${options.to.split("-").reverse().join("/")}`, [
    { x: 50, text: "Date" }, { x: 130, text: "Description" }, { x: 460, text: "(GBP) Amount", right: true }, { x: 545, text: "(GBP) Balance", right: true },
  ]);
  const signed = (pence: number, plus = "") => `${pence < 0 ? "-" : plus}${money(pence)}`;
  pages.next();
  for (const { title, opening, rows } of accounts) {
    if (pages.y > 560) pages.next();
    pages.line([{ x: 50, text: title, size: 13 }], 18);
    if (!options.silent) {
      pages.line([{ x: 50, text: "Total outgoings" }, { x: 250, text: signed(total(rows, -1) || -0), right: true }], 12);
      pages.line([{ x: 50, text: "Total deposits" }, { x: 250, text: signed(total(rows, 1), "+"), right: true }], 20);
    }
    pages.head();
    let balance = opening;
    const printed = rows.map((row) => ({ ...row, balance: (balance += row.amount) }));
    const [line, gap] = options.even ? [14, 14] : [10, 21];
    for (const { day, description, reference, amount, balance: after } of options.newestFirst ? printed.reverse() : printed) {
      const lines = wrap(description, 3);
      const above = lines.length > 2 ? 1 : 0;
      const below = [...lines.slice(above + 1), ...(reference ? [reference] : [])];
      pages.fit(line * (lines.length + 2));
      if (above) pages.line([{ x: 130, text: lines[0] ?? "" }], line);
      pages.line([{ x: 50, text: day.split("-").reverse().join("/") }, { x: 130, text: lines[above] ?? "" }, { x: 460, text: signed(amount), right: true }, { x: 545, text: signed(after), right: true }], below.length > 0 ? line : gap);
      below.forEach((text, index) => pages.line([{ x: 130, text }], index === below.length - 1 ? gap : line));
    }
    pages.y += 20;
  }
  smallPrint(pages);
  return makePdf(pages.pages, options);
}
