// Values Excel would reinterpret on open: phones ("+919876543210" becomes
// 9.19877E+11), headcount ranges ("11-50" becomes Nov-50), leading zeros.
const NUMBER_LIKE = /^[+(\d][\d ().\-/,+]*$/;

function protectForSpreadsheet(str: string): string {
  // ="..." makes Excel and Google Sheets show the value exactly as written.
  if (NUMBER_LIKE.test(str) && /\d/.test(str)) return `="${str}"`;
  // Data comes from providers: never let a cell start a formula.
  if (/^[=+\-@\t\r]/.test(str) && str.length > 1) return `'${str}`;
  return str;
}

function escapeCsvField(value: unknown): string {
  const raw = value == null ? "" : Array.isArray(value) ? value.join("\n") : String(value);
  const str = protectForSpreadsheet(raw);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function toCsv(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "";
  // Every row's keys, in first-seen order: a column some rows lack (Notes on
  // intent-search companies) still gets exported.
  const columns = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
  const header = columns.map(escapeCsvField).join(",");
  const lines = rows.map((row) => columns.map((col) => escapeCsvField(row[col])).join(","));
  return [header, ...lines].join("\r\n");
}

export function downloadCsv(filename: string, rows: Record<string, unknown>[]) {
  const csv = toCsv(rows);
  // BOM so Excel reads the file as UTF-8 (accented and non-Latin names).
  const blob = new Blob(["﻿", csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
