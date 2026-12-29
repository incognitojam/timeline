import { expect, test } from "bun:test";
import { LONGEST_TITLE } from "./pdf-layout";
import { differentTitles } from "./pdf-titles";

test("titles for one account in other months, or with nothing left to compare, say nothing", () => {
  for (const titles of [
    ["Everyday Account", "Everyday Account"],
    ["Everyday account, 1 January 2026 to 31 January 2026", "Everyday account, 1 February 2026 to 28 February 2026"],
    ["Your Everyday account statement January 2026", "Everyday account: your February 2026 statement"],
    ["Everyday Account Statement 12", "Everyday Account Statement 13"],
    ["Everyday Account statement no. 0012, page 1 of 3", "Everyday Account statement no. 0013, page 1 of 12"],
    ["Everyday Account 0012", "Everyday Account 0013"],
    ["Everyday Account 12345678 Statement 000000012", "Everyday Account 12345678 Statement 000000013"],
    ["Account number 12-34-56 12345678 Sheet 3", "Account number 12-34-56 12345678 Sheet 4"],
    ["Everyday Account 20260131", "Everyday Account 20260228"],
    ["Everyday Account 202601", "Everyday Account 202602"],
    ["Everyday Account 2026-01-31", "Everyday Account 28.02.26"],
    ["Savings account year ending 2025", "Savings account year ending 2026"],
    ["Everyday Account statement period ending 31 January 2026", "Everyday Account statement period ending 28 February 2026"],
    ["Everyday Account Statement ending 31/01/2026", "Everyday Account Statement ending 28/02/2026"],
    ["Everyday Account week ending 12", "Everyday Account week ending 13"],
    ["Everyday Account winter quarter", "Everyday Account Q2 spring"],
    ["Everyday account statement of transactions for the period from 1 January 2026 to 31 Janua", "Everyday account statement of transactions for the period from 1 March 2026 to 31 Mar"],
    ["Credit Card **** 1234 2025", "Credit Card **** 1234 2026"],
    ["Cash ISA tax year 2024/25", "Cash ISA tax year 2025/26"],
    ["Everyday Account Q1 2026", "Everyday Account Q2 2026"],
    ["Everyday Account", "", "2026", "January 2026"],
  ]) expect([titles, differentTitles(titles)]).toEqual([titles, []]);
});

test("a long title says nothing wherever its period was cut short", () => {
  const months = Array.from({ length: 12 }, (_, month) => new Date(Date.UTC(2026, month, 1)).toLocaleString("en-GB", { month: "long", timeZone: "UTC" }));
  for (let length = 1; length < LONGEST_TITLE; length++) {
    for (const between of ["to", "until", "-"]) {
      const titles = months.map((month) => `${"m".repeat(length)} for 1 ${month} 2026 ${between} 28 ${month} 2026`.slice(0, LONGEST_TITLE));
      expect([length, differentTitles(titles)]).toEqual([length, []]);
    }
  }
});

test("titles that name different accounts are each given once", () => {
  for (const [titles, different] of [
    [["Everyday Account", "Savings Account"], ["Everyday Account", "Savings Account"]],
    [["Everyday account, January 2026", "Everyday account, February 2026", "Your savings account, January 2026"], ["Everyday account, January 2026", "Your savings account, January 2026"]],
    [["Joint account", "Joint savings account"], ["Joint account", "Joint savings account"]],
    [["Savings statement Holiday", "Savings statement Car"], ["Savings statement Holiday", "Savings statement Car"]],
    [["Holiday", "Rainy day"], ["Holiday", "Rainy day"]],
    [["Credit Card **** 1234", "Credit Card **** 5678"], ["Credit Card **** 1234", "Credit Card **** 5678"]],
    [["Current Account ****1234", "Current Account ****5678"], ["Current Account ****1234", "Current Account ****5678"]],
    // The end of a number can look like a year, or like a number that counts up.
    [["Current Account ending 2021", "Current Account ending 2022"], ["Current Account ending 2021", "Current Account ending 2022"]],
    [["Visa xxxx-2021", "Visa xxxx-2022"], ["Visa xxxx-2021", "Visa xxxx-2022"]],
    [["Card •••• 0123", "Card •••• 0456"], ["Card •••• 0123", "Card •••• 0456"]],
    [["Account no. 0012", "Account no. 0013"], ["Account no. 0012", "Account no. 0013"]],
    [["Credit Card Statement **** 1234", "Credit Card Statement **** 5678"], ["Credit Card Statement **** 1234", "Credit Card Statement **** 5678"]],
    [["Visa statement no. xxxx 2021", "Visa statement no. xxxx 2022"], ["Visa statement no. xxxx 2021", "Visa statement no. xxxx 2022"]],
    [["Your card statement ending 1234", "Your card statement ending 5678"], ["Your card statement ending 1234", "Your card statement ending 5678"]],
    [["Savings 1", "Savings 2"], ["Savings 1", "Savings 2"]],
    [["Savings Account 12345678", "Savings Account 87654321"], ["Savings Account 12345678", "Savings Account 87654321"]],
    [["Account number 12345678", "Account number 87654321"], ["Account number 12345678", "Account number 87654321"]],
    [["Credit card ending 1234, 5 January 2026", "Credit card ending 5678, 5 January 2026"], ["Credit card ending 1234, 5 January 2026", "Credit card ending 5678, 5 January 2026"]],
    [["Everyday account", "Everyday saver", "Cash ISA"], ["Everyday account", "Everyday saver", "Cash ISA"]],
  ] as const) expect(differentTitles(titles)).toEqual([...different]);
});
