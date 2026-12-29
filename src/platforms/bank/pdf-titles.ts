/** Tells whether PDFs chosen together may be for different accounts, from their titles. */

import { keyOf, LONGEST_TITLE } from "./pdf-layout";

const ISO_DATE = /\b\d{4}-\d\d-\d\d\b/g;
/** The end of an account's number, with the rest hidden: "**** 1234". */
const HIDDEN = /[*\u2022x]{2,}[\s-]*(?=\d)/gi;
/** What changes from one statement to the next, beside the dates `keyOf` leaves out: numbers that count up, and periods. */
const CHANGING = new RegExp([
  // A year, which can have a month and day or the end of a tax year after it, or a number padded with zeros, unless it is said to be the account's.
  String.raw`(?<!\b(?:ending|number|no)(?: in| with)? )\b(?:(?:19|20)\d\d(?:(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])?| \d\d)?|0\d{1,3})\b`,
  String.raw`(?<=\b(?:(?:statement|page|sheet|issue|document|invoice|ref|reference)(?: (?:number|no))*|(?:period|year|quarter|month|week)(?: (?:number|no|ending))*) )\d+(?: of \d+)?\b`,
  String.raw`\bq[1-4]\b(?: (?:spring|summer|autumn|winter)\b)?|\b(?:spring|summer|autumn|winter|first|second|third|fourth) quarter\b`,
  // Between a period's dates, where a long title may have been cut short.
  String.raw`\b(?:to|until)\b`,
].join("|"), "g");

/** What is left of a title when all that goes. A hidden number's end is made one word with "hidden", so it always stays. The end of a long one may have been cut short, and the order of its words says nothing. */
function lasting(title: string): string {
  const whole = title.length < LONGEST_TITLE ? title : title.replace(/\d*\s*\S*\s*$/, "");
  return keyOf(whole.replace(ISO_DATE, " ").replace(HIDDEN, " hidden")).replace(CHANGING, " ").split(" ").filter(Boolean).sort().join(" ");
}

/** The first title of each kind, when what lasts in them differs. */
export function differentTitles(titles: readonly string[]): string[] {
  const kinds = new Map<string, string>();
  for (const title of titles) if (!kinds.has(lasting(title))) kinds.set(lasting(title), title);
  kinds.delete("");
  return kinds.size > 1 ? [...kinds.values()] : [];
}
