// The parts of the world that act on their own: approved actions being executed, vendor replies arriving after
// simulated days, injected faults, and recovery after a crash. Approved actions are executed by this code, never by
// the model, and every one carries an idempotency key so a restart can tell "already done" from "not done yet".
import { join } from "node:path";
import { createHash } from "node:crypto";
import { HOME, WORLD, readJson, writeJson, addMail, mails, today, setToday, table, saveTable, approvals, saveApprovals, log, loadJob, saveJob, jobIds, questions, project, type Approval, type Mail } from "./store.ts";
import { addDays } from "./dates.ts";

type Reaction = { id: string; when_sent_to: string; nth: number; after_days: number; body: string; attachments?: string[]; auto_reply?: boolean };
type Scenario = { reactions: Reaction[]; faults: { tool: string; attempt: number; error: string }[] };
type Pending = { id: string; due: string; mail: Omit<Mail, "id"> };

const scenario = () => readJson<Scenario>(join(WORLD, "scenario.json"), { reactions: [], faults: [] });
const pendingPath = () => join(HOME, "pending_events.json");
const counters = () => readJson<Record<string, number>>(join(HOME, "counters.json"), {});
const bump = (k: string) => { const c = counters(); c[k] = (c[k] || 0) + 1; writeJson(join(HOME, "counters.json"), c); return c[k]; };

export const idemKey = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 20);
export const isInternal = (addr: string) => addr.toLowerCase().endsWith("@" + project().our_domain);
export function knownAddresses(): Set<string> {
  const s = new Set<string>();
  for (const r of table("vendors").rows) { if (r.email) s.add(r.email.toLowerCase()); if (r.alt_email) s.add(r.alt_email.toLowerCase()); }
  for (const r of table("contacts").rows) if (r.email) s.add(r.email.toLowerCase());
  for (const m of mails()) if (m.folder === "inbox") s.add(m.from.toLowerCase()); // anyone who has written to us
  return s;
}

const CRASH = process.env.FOREMAN_CRASH || "";
function maybeCrash(point: string) {
  if (CRASH === point) { console.error(`\n[simulated crash at "${point}" - process exits now; run the same command again to recover]`); process.exit(99); }
}

/** Execute an approved (or auto-approved) side-effecting action, with retries and an idempotency check. */
export async function execute(tool: string, args: Record<string, any>, key: string, jobId: string): Promise<{ ok: boolean; result: unknown }> {
  if (tool === "send_email") {
    const already = mails().find((m) => m.idempotency_key === key);
    if (already) { log(jobId, "dedupe", { tool, idempotency_key: key, existing: already.id, note: "Already sent before; not sending again" }); return { ok: true, result: { status: "already_sent", mail_id: already.id } }; }
    for (let attempt = 1; attempt <= 3; attempt++) {
      const n = bump("send_email_attempts");
      const fault = scenario().faults.find((f) => f.tool === tool && f.attempt === n);
      if (fault) { log(jobId, "tool_error", { tool, attempt, error: fault.error, retry_in: "backoff" }); continue; }
      const m = addMail({ folder: "sent", date: today(), from: project().user, to: args.to, subject: args.subject, body: args.body, idempotency_key: key, job_id: jobId, related: args.related_ids });
      maybeCrash("after_send");
      scheduleReactions(m);
      return { ok: true, result: { status: "sent", mail_id: m.id, attempts: attempt } };
    }
    return { ok: false, result: { status: "failed", error: "Mail server kept failing after 3 attempts" } };
  }
  if (tool === "update_record") {
    const t = table(args.table);
    const keyCol = t.headers[0];
    const row = t.rows.find((r) => r[keyCol] === args.key);
    if (!row) return { ok: false, result: { error: `No row ${args.key}` } };
    const before: Record<string, string> = {};
    for (const c of args.changes as { column: string; value: string }[]) { before[c.column] = row[c.column]; row[c.column] = c.value; }
    saveTable(args.table, t.headers, t.rows);
    return { ok: true, result: { status: "updated", ref: `${args.table.replace(/\.csv$/, "")}.csv#${args.key}`, before, after: Object.fromEntries((args.changes as any[]).map((c) => [c.column, c.value])) } };
  }
  return { ok: false, result: { error: `Unknown action ${tool}` } };
}

function scheduleReactions(sent: Mail) {
  const to = sent.to.toLowerCase();
  const nth = mails().filter((m) => m.folder === "sent" && m.to.toLowerCase() === to).length;
  const pending = readJson<Pending[]>(pendingPath(), []);
  for (const r of scenario().reactions) {
    if (r.when_sent_to.toLowerCase() !== to || r.nth !== nth) continue;
    const mail = { folder: "inbox" as const, date: addDays(today(), r.after_days), from: r.when_sent_to, to: project().user, subject: (r.auto_reply ? "Automatic reply: " : "Re: ") + sent.subject, body: r.body, attachments: r.attachments, in_reply_to: sent.id, auto_reply: r.auto_reply };
    if (r.after_days === 0) addMail(mail);
    else pending.push({ id: r.id, due: mail.date, mail });
  }
  writeJson(pendingPath(), pending);
}

/** Move the simulated clock forward one day at a time, delivering replies that fall due. */
export function advanceDays(n: number): { date: string; delivered: string[] }[] {
  const out: { date: string; delivered: string[] }[] = [];
  for (let i = 0; i < n; i++) {
    const d = addDays(today(), 1);
    setToday(d);
    const pending = readJson<Pending[]>(pendingPath(), []);
    const due = pending.filter((p) => p.due <= d);
    const delivered = due.map((p) => addMail({ ...p.mail, date: d }).id);
    writeJson(pendingPath(), pending.filter((p) => p.due > d));
    out.push({ date: d, delivered });
  }
  return out;
}

/** A person approves an action. The action runs here, at once, and the job is told at its next session. */
export async function decide(id: string, decision: "approve" | "reject", by: string, comment = ""): Promise<Approval> {
  const all = approvals();
  const a = all.find((x) => x.id === id);
  if (!a) throw new Error(`No approval ${id}`);
  if (a.status !== "pending") throw new Error(`${id} is already ${a.status}`);
  a.decided_by = by; a.decided_at = today(); a.comment = comment;
  if (decision === "reject") {
    a.status = "rejected"; saveApprovals(all);
    log(a.job_id, "approval_rejected", { approval_id: id, by, comment, tool: a.tool });
    return a;
  }
  // Edits by the approver (e.g. a reworded email) are applied before execution and logged.
  a.status = "executing"; saveApprovals(all);
  log(a.job_id, "approval_granted", { approval_id: id, by, comment, tool: a.tool, idempotency_key: a.idempotency_key });
  return finishExecution(a.id);
}

async function finishExecution(id: string): Promise<Approval> {
  const a = approvals().find((x) => x.id === id)!;
  const r = await execute(a.tool, a.args, a.idempotency_key, a.job_id);
  const all = approvals();
  const cur = all.find((x) => x.id === id)!;
  cur.status = r.ok ? "done" : "failed"; cur.result = r.result;
  saveApprovals(all);
  log(a.job_id, "action_executed", { approval_id: id, tool: a.tool, ok: r.ok, result: r.result, approved_by: a.decided_by });
  return cur;
}

/** After a crash: finish any approved action that was mid-flight, without doing it twice; mark jobs interrupted. */
export async function recover(): Promise<string[]> {
  const notes: string[] = [];
  for (const a of approvals().filter((x) => x.status === "executing")) {
    const sent = mails().find((m) => m.idempotency_key === a.idempotency_key);
    log(a.job_id, "recovery", { approval_id: a.id, found_already_done: !!sent, note: sent ? `Action had completed before the crash (${sent.id}); marking done, not repeating` : "Action had not completed; executing it now" });
    notes.push(`${a.id}: ${sent ? "already done before crash, not repeated" : "re-executed"}`);
    if (sent) {
      const all = approvals(); const cur = all.find((x) => x.id === a.id)!;
      cur.status = "done"; cur.result = { status: "sent", mail_id: sent.id, recovered: true }; saveApprovals(all);
      // The reply that the send would have scheduled may be missing if the crash came first.
      const pend = readJson<Pending[]>(pendingPath(), []);
      if (!pend.some((p) => p.mail.in_reply_to === sent.id) && !mails().some((m) => m.in_reply_to === sent.id)) scheduleReactions(sent);
    } else await finishExecution(a.id);
  }
  for (const id of jobIds()) {
    const s = loadJob(id);
    if (s?.in_session) {
      s.in_session = false; s.status = "running"; saveJob(s);
      log(id, "recovery", { note: "Process stopped in the middle of a work session; the next session resumes from the saved plan and journal" });
      notes.push(`${id}: interrupted session, will resume`);
    }
  }
  return notes;
}

/** Which jobs have something to do now: a wait satisfied (reply arrived, date reached, approvals decided, answer given). */
export function dueJobs(): { id: string; why: string[] }[] {
  const out: { id: string; why: string[] }[] = [];
  const t = today();
  for (const id of jobIds()) {
    const s = loadJob(id);
    if (!s) continue;
    if (s.status === "running") { out.push({ id, why: ["work in progress"] }); continue; }
    if (s.status !== "waiting" && s.status !== "needs_human") continue;
    const why: string[] = [];
    const newMail = mails().filter((m) => m.folder === "inbox" && !s.seen_mail.includes(m.id));
    const myPending = approvals().filter((a) => a.job_id === id && a.status === "pending");
    for (const w of s.waits) {
      if (w.type === "mail_from") { const v = w.value.toLowerCase().replace(/^@/, "");
        const hit = newMail.filter((m) => { const f = m.from.toLowerCase(); return v.includes("@") ? f === v : f.endsWith("@" + v) || f.endsWith("." + v); }); if (hit.length) why.push(`reply from ${w.value} (${hit.map((m) => m.id).join(", ")})`); }
      if (w.type === "date" && w.value <= t) why.push(`date ${w.value} reached`);
      if (w.type === "approval" && (w.value === "all" ? !myPending.length && approvals().some((a) => a.job_id === id) : approvals().find((a) => a.id === w.value && a.status !== "pending"))) why.push(`approval ${w.value} decided`);
      if (w.type === "answer" && questions().find((q) => q.id === w.value && q.status === "answered")) why.push(`answer to ${w.value} received`);
    }
    if (why.length) out.push({ id, why: [...new Set(why)] });
  }
  return out;
}
