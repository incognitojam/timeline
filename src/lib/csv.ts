/**
 * Minimal CSV parser shared by the file-based export parsers (Amex, Fitbit,
 * LinkedIn, Reddit). Handles quoted fields with embedded commas, newlines,
 * and escaped quotes — Amex addresses routinely span multiple lines inside
 * one field. Header keys are trimmed; pass `trimValues` for exports with
 * padded cells (Fitbit).
 */
export function parseCSV(
  content: string,
  options: { trimValues?: boolean } = {}
): Record<string, string>[] {
  const trimValues = options.trimValues ?? false;
  const lines: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    if (char === '"') {
      current += char; // Keep the quote for parseCSVLine
      if (inQuotes && content[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "\n" && !inQuotes) {
      lines.push(current);
      current = "";
    } else if (char !== "\r") {
      current += char;
    }
  }
  if (current) lines.push(current);

  if (lines.length < 2) return [];

  const headers = parseCSVLine(lines[0], trimValues);
  const results: Record<string, string>[] = [];

  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const values = parseCSVLine(lines[i], trimValues);
    if (values.length >= headers.length) {
      const row: Record<string, string> = {};
      headers.forEach((h, idx) => (row[h.trim()] = values[idx] || ""));
      results.push(row);
    }
  }

  return results;
}

function parseCSVLine(line: string, trimValues: boolean): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "," && !inQuotes) {
      result.push(trimValues ? current.trim() : current);
      current = "";
    } else {
      current += char;
    }
  }
  result.push(trimValues ? current.trim() : current);
  return result;
}

export interface DelimitedRow {
  /** 1-based line the row starts on. */
  line: number;
  /** A blank row comes directly before this one. */
  afterBlank: boolean;
  cells: string[];
}

/**
 * Splits delimited text into rows of cells without assuming a header, a width
 * or a delimiter, for files whose layout has to be worked out. A quote opens a
 * quoted cell only at the cell's start, so one inside plain text stays text.
 */
export function parseDelimited(text: string, delimiter: string): { rows: DelimitedRow[]; unclosedQuoteLine: number | null } {
  const rows: DelimitedRow[] = [];
  let cells: string[] = [];
  let cell = "";
  /** The cell has more than spaces in it. Checking the cell itself at each quote would take ever longer in a long one. */
  let filled = false;
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  let quoteLine = 1;
  let afterBlank = false;
  const add = (char: string) => {
    cell += char;
    filled ||= char.trim() !== "";
  };
  const endCell = () => {
    cells.push(cell);
    cell = "";
    filled = false;
  };
  const endRow = () => {
    endCell();
    const blank = cells.every((value) => !value.trim());
    if (!blank) rows.push({ line: rowLine, afterBlank, cells });
    afterBlank = blank;
    cells = [];
  };
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (char === "\n") line++;
    if (quoted) {
      if (char !== '"') add(char);
      else if (text[i + 1] === '"') {
        add('"');
        i++;
      } else quoted = false;
    } else if (char === '"' && !filled) {
      cell = "";
      quoted = true;
      quoteLine = line;
    } else if (char === delimiter) {
      endCell();
    } else if (char === "\n" || (char === "\r" && text[i + 1] !== "\n")) {
      if (char === "\r") line++;
      endRow();
      rowLine = line;
    } else if (char !== "\r") add(char);
  }
  if (cell || cells.length > 0) endRow();
  return { rows, unclosedQuoteLine: quoted ? quoteLine : null };
}
