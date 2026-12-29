/**
 * Reads a PDF statement on a thread of its own, so that `readPdf` can stop one
 * that takes too long or too much memory. The library runs no scripts from the
 * file and, given its bytes, loads nothing else.
 */

import { getDocumentProxy, getResolvedPDFJS } from "unpdf";
import { type PdfTable, type PdfText, readPdfTables } from "./pdf-layout";
import { StatementError } from "./table";

/** `failed` is the kind of error, which never quotes the file. */
export type PdfReply = { tables: PdfTable[] } | { refused: string } | { failed: string };

const MOST_PAGES = 200;
const MOST_TEXT = 200_000;
/** Of the tables together, so that what is read from a PDF is no more work than a large CSV. */
const MOST_CSV = 5_000_000;

const TOO_MUCH = "This PDF has too much text to be a statement.";

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof getDocumentProxy>>["getPage"]>>;

/** More outlines than a page's lines and boxes, so they may be letters. */
const MANY_PATHS = 100;
/** Less text than this on a page with a large image may be only what a program printed over a scan, such as its number. */
const LITTLE_TEXT = 500;

type Matrix = readonly [number, number, number, number, number, number];
const within = ([a, b, c, d, e, f]: Matrix, [g, h, i, j, k, l]: Matrix): Matrix =>
  [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f];

/** Whether a page is mostly images, or has letters drawn as outlines in place of any text. */
async function isPicture(page: Page, hasText: boolean): Promise<boolean> {
  const { OPS } = await getResolvedPDFJS();
  const images = new Set<number>(Object.entries(OPS).flatMap(([name, op]) => (/^paint.*Image/.test(name) ? [op] : [])));
  const { fnArray, argsArray } = await page.getOperatorList();
  if (!hasText && fnArray.filter((op) => op === OPS.constructPath).length > MANY_PATHS) return true;
  // An image fills a square of one unit, so the space it takes is how far that has been stretched.
  let [now, covered]: [Matrix, number] = [[1, 0, 0, 1, 0, 0], 0];
  const saved: Matrix[] = [];
  for (const [index, op] of fnArray.entries()) {
    if (op === OPS.save || op === OPS.paintFormXObjectBegin) saved.push(now);
    if (op === OPS.restore || op === OPS.paintFormXObjectEnd) now = saved.pop() ?? now;
    const moved: unknown = op === OPS.transform ? argsArray[index] : op === OPS.paintFormXObjectBegin ? argsArray[index]?.[0] : null;
    if (moved) now = within(now, moved as Matrix);
    if (images.has(op)) covered += Math.abs(now[0] * now[3] - now[1] * now[2]);
  }
  const [left = 0, bottom = 0, right = 0, top = 0] = page.view;
  return covered > (right - left) * (top - bottom) * 0.25;
}

async function readPages(bytes: Uint8Array): Promise<{ pages: PdfText[][]; pictures: number[] }> {
  // Errors only: the library's warnings can quote the file.
  const pdf = await getDocumentProxy(bytes, { verbosity: 0, useSystemFonts: false, disableFontFace: true });
  if (pdf.numPages > MOST_PAGES) throw new StatementError(`This PDF has more than ${MOST_PAGES} pages.`);
  const pages: PdfText[][] = [];
  const suspects: { page: Page; hasText: boolean; sideways: boolean }[] = [];
  let total = 0;
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    // Where the page is shown, which may be turned from how it is stored.
    const [a = 1, b = 0, c = 0, d = -1, e = 0, f = 0] = page.getViewport({ scale: 1 }).transform as number[];
    const { items } = await page.getTextContent();
    total += items.length;
    if (total > MOST_TEXT) throw new StatementError(TOO_MUCH);
    // Text printed sideways is never part of the table.
    const upright = items.flatMap((item) => {
      if (!("str" in item) || !item.str.trim()) return [];
      const [along = 0, up = 0, , , x = 0, y = 0] = item.transform as number[];
      const [size, slant, left] = [a * along + c * up, b * along + d * up, a * x + c * y + e];
      return slant === 0 && size > 0 ? [{ text: item.str, left, right: left + item.width * Math.hypot(a, b), y: b * x + d * y + f, size }] : [];
    });
    pages.push(upright);
    const hasText = upright.length > 0;
    if (upright.reduce((length, { text }) => length + text.length, 0) < LITTLE_TEXT) suspects.push({ page, hasText, sideways: !hasText && items.some((item) => "str" in item && item.str.trim() !== "") });
  }
  if (pages.every((page) => page.length === 0)) throw new StatementError("This PDF is a picture of a statement, with no text to read. Download the statement again rather than scanning it.");
  const pictures: number[] = [];
  for (const { page, hasText, sideways } of suspects) if (sideways || await isPicture(page, hasText)) pictures.push(page.pageNumber);
  return { pages, pictures };
}

async function read(bytes: Uint8Array): Promise<PdfReply> {
  try {
    const { pages, pictures } = await readPages(bytes);
    const tables = readPdfTables(pages, pictures);
    if (tables.reduce((total, { csv }) => total + csv.length, 0) > MOST_CSV) throw new StatementError(TOO_MUCH);
    return { tables };
  } catch (error) {
    if (error instanceof StatementError) return { refused: error.message };
    if (error instanceof Error && error.name === "PasswordException") return { refused: "This PDF is protected with a password. Save a copy without one, then choose that." };
    return { failed: error instanceof Error ? error.name : "Unknown" };
  }
}

self.onmessage = async (event: MessageEvent<Uint8Array>) => postMessage(await read(event.data));
