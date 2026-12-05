import { currentLanguage } from "./i18n";

/**
 * One value as a CSV cell. Text that a spreadsheet would run as a formula is shown as text instead:
 * names and notes in these files are typed by buyers. A phone number such as +25779000000 is left alone.
 */
export function csvCell(value: any) {
  let text = value === undefined || value === null ? "" : String(value);
  if (typeof value !== "number" && /^[=+\-@\t\r]/.test(text) && !/^[+-]?\d+$/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Rows of values as a CSV file's text. */
export const csvText = (rows: any[][]) => rows.map((row) => row.map(csvCell).join(",")).join("\n") + "\n";

/** A file to download: in French, marked as UTF-8 so that Excel reads the accents. */
export const csvFile = (rows: any[][]) => (currentLanguage() === "fr" ? "\ufeff" : "") + csvText(rows);
