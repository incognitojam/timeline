import { expect, test } from "bun:test";
import { MAX_CORRECTION_LENGTH, transcriptMatches, validCorrectionText } from "./transcript-corrections";

test("numbers exact phrases in reading order without crossing turns or matching inside words", () => {
  const turns = [{ text: "🚌 Merry, Merry! Merryland merry" }, { text: "Merry Christmas!" }];
  expect(transcriptMatches(turns, "Merry")).toEqual([
    { turn: 0, start: 3, end: 8 }, { turn: 0, start: 10, end: 15 }, { turn: 1, start: 0, end: 5 },
  ]);
  expect(transcriptMatches(turns, "merry Merry")).toEqual([]);
  expect(transcriptMatches(turns, "Merry Christmas")).toEqual([{ turn: 1, start: 0, end: 15 }]);
  expect(transcriptMatches([{ text: "a a a" }], "a a")).toEqual([{ turn: 0, start: 0, end: 3 }]);
});

test("matches punctuation literally and respects non-ASCII letters and combining accents", () => {
  for (const name of ["R&D", "O’Connor", "A+B", "Dr. Gray", "C++"]) {
    expect(transcriptMatches([{ text: "“" + name + "”" }], name)).toEqual([{ turn: 0, start: 1, end: 1 + name.length }]);
  }
  expect(transcriptMatches([{ text: "éAnn Ann\u0301 𐐀Ann Ann2 Ann_3" }], "Ann")).toEqual([]);
});

test("corrections must be a bounded single line of well-formed text", () => {
  for (const bad of [null, "", " ", " trailing ", "a  b", "a\nb", "\ud83c", "a\u2028b", "x".repeat(MAX_CORRECTION_LENGTH + 1)]) {
    expect(validCorrectionText(bad)).toBe(false);
  }
  expect(validCorrectionText("x".repeat(MAX_CORRECTION_LENGTH))).toBe(true);
  expect(transcriptMatches([{ text: "a" }], "")).toEqual([]);
});
