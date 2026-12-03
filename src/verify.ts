// Checks a finished report before the person sees it: every ref must resolve to a real row, document line, mail or
// journal entry, and every id or email address mentioned must exist in the project. This is the guard against
// made-up vendors, items and sources.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { WORLD, table, listTables, readDoc, mails, journal, approvals, questions, jobIds } from "./store.ts";

const ID_RE = /\b(SUB-\d{3}|V\d{2}|PO-\d{4}(?:-\d+)?|DEL-\d{4}(?:-\d+)?|RFI-\d{3}|A-\d{3}|MS-[A-Z]+|M-\d{4}|AP-\d{3}|Q-\d{3}|J-\d{3})\b/g;
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

function knownIds(): Set<string> {
  const s = new Set<string>();
  for (const t of listTables()) { const x = table(t); for (const r of x.rows) for (const v of Object.values(r)) for (const m of v.match(ID_RE) || []) s.add(m); for (const r of x.rows) s.add(r[x.headers[0]]); }
  for (const m of mails()) { s.add(m.id); for (const x of (m.subject + " " + m.body).match(ID_RE) || []) s.add(x); }
  for (const a of approvals()) s.add(a.id);
  for (const q of questions()) s.add(q.id);
  for (const j of jobIds()) s.add(j);
  return s;
}
function knownEmails(): Set<string> {
  const s = new Set<string>();
  for (const t of ["vendors", "contacts"]) for (const r of table(t).rows) for (const v of Object.values(r)) for (const e of v.match(EMAIL_RE) || []) s.add(e.toLowerCase());
  for (const m of mails()) { s.add(m.from.toLowerCase()); s.add(m.to.toLowerCase()); }
  return s;
}

export function resolveRef(jobId: string, ref: string): string | null {
  const r = ref.trim().replace(/^tables\//, "");
  let m = r.match(/^(?:mail:)?(M-\d{4})$/);
  if (m) return mails().some((x) => x.id === m![1]) ? null : `mail ${m[1]} does not exist`;
  m = r.match(/^(?:approval:)?(AP-\d{3})$/);
  if (m) return approvals().some((x) => x.id === m![1]) ? null : `approval ${m[1]} does not exist`;
  m = r.match(/^journal:#?(\d+)$/);
  if (m) return journal(jobId).some((e) => e.seq === Number(m![1])) ? null : `journal entry ${m[1]} does not exist`;
  m = r.match(/^([\w-]+\.csv)#(.+)$/);
  if (m) {
    if (!listTables().includes(m[1])) return `table ${m[1]} does not exist`;
    const t = table(m[1]);
    return t.rows.some((row) => row[t.headers[0]] === m![2]) ? null : `${m[1]} has no row ${m[2]}`;
  }
  m = r.match(/^(docs\/[^#]+?)(?:#L(\d+)(?:-L?(\d+))?)?$/);
  if (m) {
    if (!existsSync(join(WORLD, m[1]))) return `document ${m[1]} does not exist`;
    if (m[2] && Number(m[2]) > readDoc(m[1]).split("\n").length) return `${m[1]} has no line ${m[2]}`;
    return null;
  }
  return `unrecognised ref format "${ref}" (use table.csv#key, docs/...#L12, mail:M-0001 or journal:<seq>)`;
}

export function verifyReport(jobId: string, report: any): { ok: boolean; problems: string[]; checked_refs: number; checked_ids: number } {
  const problems: string[] = [];
  const ids = knownIds(), emails = knownEmails();
  let refs = 0, idCount = 0;
  for (const f of report?.findings || []) {
    if (!f.refs?.length) problems.push(`${f.item}: no source refs`);
    for (const r of f.refs || []) { refs++; const p = resolveRef(jobId, r); if (p) problems.push(`${f.item}: ${p}`); }
    if (typeof f.confidence !== "number" || f.confidence < 0 || f.confidence > 1) problems.push(`${f.item}: confidence must be a number 0-1`);
  }
  const text = JSON.stringify(report);
  for (const id of new Set(text.match(ID_RE) || [])) { idCount++; if (!ids.has(id)) problems.push(`unknown id ${id} (not in any table or mail)`); }
  for (const e of new Set((text.match(EMAIL_RE) || []).map((x) => x.toLowerCase()))) if (!emails.has(e)) problems.push(`unknown email address ${e}`);
  return { ok: problems.length === 0, problems, checked_refs: refs, checked_ids: idCount };
}

/** The text behind a ref, for grounding checks. */
export function sourceText(jobId: string, ref: string): string | null {
  if (resolveRef(jobId, ref)) return null;
  const r = ref.trim().replace(/^tables\//, "");
  let m = r.match(/^(?:mail:)?(M-\d{4})$/);
  if (m) { const x = mails().find((y) => y.id === m![1])!; return `${x.date} ${x.subject} ${x.body}`; }
  m = r.match(/^journal:#?(\d+)$/);
  if (m) return JSON.stringify(journal(jobId).find((e) => e.seq === Number(m![1]))?.data ?? "");
  m = r.match(/^(?:approval:)?(AP-\d{3})$/);
  if (m) return JSON.stringify(approvals().find((x) => x.id === m![1]) ?? "");
  m = r.match(/^([\w-]+\.csv)#(.+)$/);
  if (m) { const t = table(m[1]); return Object.values(t.rows.find((row) => row[t.headers[0]] === m![2]) || {}).join(" "); }
  m = r.match(/^(docs\/[^#]+?)(?:#L(\d+).*)?$/);
  if (m) return readDoc(m[1]);
  return null;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** Ways a date may be written in a source: 2027-01-25, 25 January 2027, 25 Jan, January 25, 25/01/2027. */
function dateForms(iso: string): string[] {
  const [y, mo, d] = iso.split("-").map(Number);
  const M = MONTHS[mo - 1], m3 = M.slice(0, 3);
  return [iso, `${d} ${M}`, `${d} ${m3}`, `${M} ${d}`, `${m3} ${d}`, `${String(d).padStart(2, "0")}/${String(mo).padStart(2, "0")}/${y}`];
}
/** A date value is grounded if at least one cited source contains it (in any usual written form). */
export function dateGrounded(jobId: string, iso: string, refs: string[]): boolean {
  const forms = dateForms(iso).map((f) => f.toLowerCase());
  return refs.some((r) => { const t = (sourceText(jobId, r) || "").toLowerCase(); return forms.some((f) => t.includes(f)); });
}
