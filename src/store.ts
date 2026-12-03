// Everything Foreman knows lives on disk under FOREMAN_HOME (default ./.foreman), so a restart loses nothing:
//   world/         a working copy of the project (tables, docs, mailbox) that tools read and change
//   clock.json     the simulated date
//   approvals.json actions waiting for, or decided by, a person
//   outbox keys    idempotency keys of every external action already done (inside world/mailbox.json)
//   jobs/<id>/     state.json (plan, notes, waits, status) and journal.jsonl (append-only, hash-chained)
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, rmSync, renameSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
import { parseCsv, toCsv, type Row } from "./csv.ts";

export const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
export const HOME = resolve(process.env.FOREMAN_HOME || join(ROOT, ".foreman"));
export const WORLD = join(HOME, "world");

export function readJson<T>(p: string, fallback: T): T {
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as T) : fallback;
}
/** Write via a temp file and rename, so a crash mid-write never leaves half a file. */
export function writeJson(p: string, v: unknown) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(v, null, 2));
  renameSync(tmp, p);
}

// ---------- world ----------
export function initWorld(project = join(ROOT, "projects", "alpha"), opts: { force?: boolean } = {}) {
  if (existsSync(HOME) && !opts.force) throw new Error(`${HOME} already exists. Use "foreman reset" to start over.`);
  rmSync(HOME, { recursive: true, force: true });
  mkdirSync(HOME, { recursive: true });
  cpSync(project, WORLD, { recursive: true });
  const scenario = readJson<{ start_date: string }>(join(WORLD, "scenario.json"), { start_date: "2027-01-11" });
  writeJson(join(HOME, "clock.json"), { today: scenario.start_date, start: scenario.start_date });
  writeJson(join(HOME, "approvals.json"), []);
  writeJson(join(HOME, "questions.json"), []);
  writeJson(join(HOME, "fired.json"), []);
}
export function ensureWorld() {
  if (!existsSync(join(HOME, "clock.json"))) initWorld();
}
export const project = () => readJson<{ name: string; our_domain: string; user: string; sources: Record<string, string> }>(join(WORLD, "project.json"), null as never);
export const today = () => readJson<{ today: string }>(join(HOME, "clock.json"), { today: "" }).today;
export const setToday = (d: string) => writeJson(join(HOME, "clock.json"), { ...readJson(join(HOME, "clock.json"), {}), today: d });

export function table(name: string): { headers: string[]; rows: Row[] } {
  const p = join(WORLD, "tables", name.endsWith(".csv") ? name : name + ".csv");
  if (!existsSync(p)) throw new Error(`No table ${name}. Known: ${listTables().join(", ")}`);
  return parseCsv(readFileSync(p, "utf8"));
}
export function saveTable(name: string, headers: string[], rows: Row[]) {
  const p = join(WORLD, "tables", name.endsWith(".csv") ? name : name + ".csv");
  const tmp = p + ".tmp";
  writeFileSync(tmp, toCsv(rows, headers));
  renameSync(tmp, p);
}
export const listTables = () => readdirSync(join(WORLD, "tables")).filter((f) => f.endsWith(".csv"));
export function readDoc(path: string): string {
  const p = resolve(WORLD, path);
  if (!p.startsWith(resolve(WORLD, "docs"))) throw new Error("Documents must be under docs/");
  if (!existsSync(p)) throw new Error(`No document ${path}`);
  return readFileSync(p, "utf8");
}

// ---------- mail ----------
export type Mail = { id: string; folder: "inbox" | "sent"; date: string; from: string; to: string; subject: string; body: string; attachments?: string[]; idempotency_key?: string; job_id?: string; related?: string[]; in_reply_to?: string; auto_reply?: boolean };
const MAILBOX = () => join(WORLD, "mailbox.json");
export const mails = () => readJson<Mail[]>(MAILBOX(), []);
export function addMail(m: Omit<Mail, "id">): Mail {
  const all = mails();
  const mail = { id: `M-${String(all.length + 1).padStart(4, "0")}`, ...m } as Mail;
  all.push(mail);
  writeJson(MAILBOX(), all);
  return mail;
}

// ---------- approvals and questions ----------
export type Approval = {
  id: string; job_id: string; tool: string; args: Record<string, unknown>; reason: string; preview: string;
  idempotency_key: string; status: "pending" | "approved" | "executing" | "done" | "rejected" | "failed";
  created: string; decided_by?: string; decided_at?: string; comment?: string; result?: unknown;
};
export const approvals = () => readJson<Approval[]>(join(HOME, "approvals.json"), []);
export const saveApprovals = (a: Approval[]) => writeJson(join(HOME, "approvals.json"), a);
export type Question = { id: string; job_id: string; question: string; options?: string[]; status: "open" | "answered"; answer?: string; asked: string; answered_by?: string };
export const questions = () => readJson<Question[]>(join(HOME, "questions.json"), []);
export const saveQuestions = (q: Question[]) => writeJson(join(HOME, "questions.json"), q);

// ---------- jobs ----------
export type PlanStep = { id: string; step: string; status: "todo" | "doing" | "waiting" | "done" | "skipped" };
export type Wait = { type: "mail_from" | "date" | "approval" | "answer"; value: string; note?: string };
export type JobState = {
  id: string; goal: string; created: string; status: "running" | "waiting" | "done" | "failed" | "needs_human";
  plan: PlanStep[]; notes: string[]; waits: Wait[]; sessions: number; steps: number;
  seen_mail: string[]; last_session_end?: string; report?: unknown; usage: { input_tokens: number; output_tokens: number; cost_usd: number; llm_calls: number; llm_ms: number };
  in_session?: boolean;
};
export const jobDir = (id: string) => join(HOME, "jobs", id);
export const jobIds = () => (existsSync(join(HOME, "jobs")) ? readdirSync(join(HOME, "jobs")).sort() : []);
export const loadJob = (id: string) => readJson<JobState>(join(jobDir(id), "state.json"), null as never);
export const saveJob = (s: JobState) => writeJson(join(jobDir(s.id), "state.json"), s);
export function newJobId(): string {
  const n = jobIds().length + 1;
  return `J-${String(n).padStart(3, "0")}`;
}

// ---------- journal: append-only, each entry carries the hash of the one before ----------
export type Entry = { seq: number; ts: string; sim_date: string; type: string; data: Record<string, unknown>; prev: string; hash: string };
const jpath = (id: string) => join(jobDir(id), "journal.jsonl");
export function journal(id: string): Entry[] {
  if (!existsSync(jpath(id))) return [];
  return readFileSync(jpath(id), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const hashOf = (e: Omit<Entry, "hash">) => createHash("sha256").update(JSON.stringify([e.seq, e.ts, e.sim_date, e.type, e.data, e.prev])).digest("hex").slice(0, 16);
export function log(id: string, type: string, data: Record<string, unknown>): Entry {
  mkdirSync(jobDir(id), { recursive: true });
  const all = journal(id);
  const last = all[all.length - 1];
  const base = { seq: (last?.seq ?? 0) + 1, ts: new Date().toISOString(), sim_date: today(), type, data, prev: last?.hash ?? "genesis" };
  const e = { ...base, hash: hashOf(base) };
  appendFileSync(jpath(id), JSON.stringify(e) + "\n");
  return e;
}
export function verifyJournal(id: string): { ok: boolean; entries: number; broken_at?: number } {
  const all = journal(id);
  let prev = "genesis";
  for (const e of all) {
    const { hash, ...base } = e;
    if (e.prev !== prev || hashOf(base) !== hash) return { ok: false, entries: all.length, broken_at: e.seq };
    prev = hash;
  }
  return { ok: true, entries: all.length };
}
