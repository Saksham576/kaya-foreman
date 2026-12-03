// Minimal RFC 4180 CSV reader/writer (quoted fields, embedded commas, quotes and newlines). No dependencies.
export type Row = Record<string, string>;

export function parseCsv(text: string): { headers: string[]; rows: Row[] } {
  const records: string[][] = [];
  let field = "", rec: string[] = [], q = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { rec.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      rec.push(field); field = "";
      if (rec.some((x) => x !== "")) records.push(rec);
      rec = [];
    } else field += c;
  }
  if (field !== "" || rec.length) { rec.push(field); if (rec.some((x) => x !== "")) records.push(rec); }
  const headers = records.shift() || [];
  const rows = records.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ""])));
  return { headers, rows };
}

const cell = (v: string) => (/[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
export function toCsv(rows: Row[], headers?: string[]): string {
  const h = headers || Object.keys(rows[0] || {});
  return [h.map(cell).join(","), ...rows.map((r) => h.map((k) => cell(r[k] ?? "")).join(","))].join("\n") + "\n";
}
