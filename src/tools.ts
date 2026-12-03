// The tools the agent acts through. Each tool has a kind:
//   read        no side effects
//   reversible  changes our own records; logged with before/after so it can be undone
//   gated       leaves our walls (email to outsiders) or changes a formal record: a person must approve first
//   control     plan, notes, waiting, asking, finishing
// Every call and result is written to the job's journal by the agent loop.
import { createHash } from "node:crypto";
import { table, listTables, readDoc, mails, project, approvals, saveApprovals, questions, saveQuestions, today, log, journal, loadJob, saveJob, type Wait } from "./store.ts";
import { addDays, diffDays, isIsoDate } from "./dates.ts";
import { execute, idemKey, isInternal, knownAddresses } from "./world.ts";
import { SPECIALISTS } from "./specialists.ts";
import { verifyReport, resolveRef, dateGrounded } from "./verify.ts";
import type { ToolDecl } from "./llm.ts";

export type Ctx = { jobId: string; endSession?: { reason: string; status: "waiting" | "done" | "needs_human" } };
type Tool = { kind: "read" | "reversible" | "gated" | "control" | "specialist"; decl: ToolDecl; run: (a: any, c: Ctx) => Promise<unknown> | unknown };

const POLICY = {
  followup_min_days: 3,
  // Columns whose values are formal decisions: changing them needs a person.
  protected: { "submittals.status": ["Approved", "Approved as Noted", "Revise and Resubmit", "Rejected"], "purchase_orders.status": ["Closed", "Cancelled"] } as Record<string, string[]>,
};
export const policy = POLICY;

const S = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties: props, required });
const str = (description: string) => ({ type: "string", description });
const arr = (items: unknown, description = "") => ({ type: "array", items, description });

/** Each row with its ref, plus days_past_<col> for every date column (today minus the date; positive = in the past),
 *  so a condition like "more than a week late" is read off a number instead of being worked out by the model. */
function rowsWithRefs(name: string, rows: Record<string, string>[], keyCol: string) {
  const t = today();
  return rows.map((r) => {
    const extra: Record<string, number> = {};
    for (const [k, v] of Object.entries(r)) if (isIsoDate(v)) extra[`days_past_${k}`] = diffDays(t, v);
    return { ref: `${name}#${r[keyCol]}`, ...r, ...extra };
  });
}
/** Columns that hold a small set of codes (status and the like): the values in use, so the agent writes one of them. */
export function vocab(name: string): Record<string, string[]> {
  const t = table(name), out: Record<string, string[]> = {};
  for (const h of t.headers.slice(1)) {
    const vals = [...new Set(t.rows.map((r) => r[h]).filter(Boolean))];
    if (/status|state|type|category/i.test(h) && vals.length <= 10) out[h] = vals;
  }
  return out;
}

export const TOOLS: Record<string, Tool> = {
  list_sources: {
    kind: "read",
    decl: { name: "list_sources", description: "List every data source on the project (tables with columns and row counts, documents, mailbox). Call this first on any job to find what exists.", parameters: S({}) },
    run: () => ({
      project: project().name, today: today(), our_domain: project().our_domain, you_work_for: project().user,
      tables: listTables().map((t) => { const x = table(t); return { table: t, key_column: x.headers[0], columns: x.headers, rows: x.rows.length, about: project().sources[`tables/${t}`] }; }),
      documents: Object.entries(project().sources).filter(([k]) => k.startsWith("docs/")).map(([path, about]) => ({ path, about })),
      mailbox: { messages: mails().length, inbox: mails().filter((m) => m.folder === "inbox").length },
      specialists: Object.entries(SPECIALISTS).map(([name, s]) => ({ name, description: s.description, example_input: s.input })),
    }),
  },
  read_table: {
    kind: "read",
    decl: {
      name: "read_table", description: "Read rows from a table. Optional filters (all must match; op is eq, ne, lt, le, gt, ge or contains; dates compare as text YYYY-MM-DD). Each date column also comes back as days_past_<column> (today minus that date). Every row comes back with a ref like submittals.csv#SUB-001 that you must cite.",
      parameters: S({ table: str("e.g. submittals.csv"), filters: arr(S({ column: str("column name"), op: str("eq|ne|lt|le|gt|ge|contains"), value: str("value") }, ["column", "op", "value"])) }, ["table"]),
    },
    run: (a) => {
      const name = a.table.replace(/^tables\//, "").replace(/(\.csv)?$/, ".csv");
      const t = table(name);
      let rows = t.rows;
      for (const f of a.filters || []) {
        if (!t.headers.includes(f.column)) throw new Error(`No column ${f.column} in ${name}. Columns: ${t.headers.join(", ")}`);
        const v = String(f.value);
        rows = rows.filter((r) => {
          const x = r[f.column] ?? "";
          switch (f.op) { case "eq": return x === v; case "ne": return x !== v; case "lt": return x !== "" && x < v; case "le": return x !== "" && x <= v; case "gt": return x > v; case "ge": return x >= v; case "contains": return x.toLowerCase().includes(v.toLowerCase()); default: throw new Error(`Unknown op ${f.op}`); }
        });
      }
      return { table: name, key_column: t.headers[0], today: today(), count: rows.length, of_total: t.rows.length, allowed_values: vocab(name), rows: rowsWithRefs(name, rows, t.headers[0]) };
    },
  },
  read_document: {
    kind: "read",
    decl: { name: "read_document", description: "Read a document under docs/ with line numbers. Cite lines as path#L12.", parameters: S({ path: str("e.g. docs/specs/23_64_00_water_cooled_chillers.md") }, ["path"]) },
    run: (a) => ({ path: a.path, lines: readDoc(a.path).split("\n").map((l, i) => `L${i + 1}: ${l}`).join("\n") }),
  },
  search_mail: {
    kind: "read",
    decl: { name: "search_mail", description: "Search the project mailbox (inbox and sent). Filters are optional. Cite messages as mail:M-0001.", parameters: S({ text: str("words in subject or body"), address: str("from or to address"), since: str("YYYY-MM-DD"), folder: str("inbox or sent") }) },
    run: (a) => mails().filter((m) => (!a.folder || m.folder === a.folder) && (!a.since || m.date >= a.since) && (!a.address || [m.from, m.to].some((x) => x.toLowerCase() === a.address.toLowerCase())) && (!a.text || (m.subject + " " + m.body).toLowerCase().includes(a.text.toLowerCase())))
      .map((m) => ({ ref: `mail:${m.id}`, folder: m.folder, date: m.date, from: m.from, to: m.to, subject: m.subject, body: m.body, related: m.related })),
  },
  update_record: {
    kind: "reversible",
    decl: {
      name: "update_record", description: "Change cells in one row of a table (our own records). Give the reason and the sources (refs) the new values come from. Formal decisions (e.g. setting a submittal to Approved or Revise and Resubmit) are sent to a person for approval automatically.",
      parameters: S({ table: str("e.g. submittals.csv"), key: str("row key, e.g. SUB-004"), changes: arr(S({ column: str(""), value: str("") }, ["column", "value"])), reason: str("why"), sources: arr({ type: "string" }, "refs the values come from, e.g. mail:M-0007") }, ["table", "key", "changes", "reason", "sources"]),
    },
    run: async (a, c) => {
      const name = a.table.replace(/^tables\//, "").replace(/(\.csv)?$/, ".csv");
      const t = table(name);
      const row = t.rows.find((r) => r[t.headers[0]] === a.key);
      if (!row) throw new Error(`No row ${a.key} in ${name}`);
      for (const ch of a.changes) if (!t.headers.includes(ch.column)) throw new Error(`No column ${ch.column} in ${name}`);
      if (t.headers[0] && a.changes.some((ch: any) => ch.column === t.headers[0])) throw new Error("The key column cannot be changed");
      if (!a.sources?.length) throw new Error("Give at least one source ref for the new values");
      const bad = (a.sources as string[]).map((r) => [r, resolveRef(c.jobId, r)]).filter(([, p]) => p);
      if (bad.length) throw new Error(`Sources must be real refs: ${bad.map(([r, p]) => `${r} (${p})`).join("; ")}`);
      // Codes must be ones the table already uses (no invented statuses like "Pending").
      const tname = String(a.table).replace(/^tables\//, "").replace(/(\.csv)?$/, ".csv");
      const voc = vocab(tname);
      const badCode = (a.changes as { column: string; value: string }[]).filter((ch) => voc[ch.column] && ch.value && !voc[ch.column].includes(ch.value) && !(POLICY.protected[tname.replace(/\.csv$/, "") + "." + ch.column] || []).includes(ch.value));
      if (badCode.length) return { status: "refused", reason: badCode.map((b) => `${b.column}="${b.value}" is not a value this table uses; use one of: ${voc[b.column].join(", ")}`).join("; ") };
      // Grounding: a date written to a record must appear in one of the cited sources. No source, no date.
      const ungrounded = (a.changes as { column: string; value: string }[]).filter((ch) => isIsoDate(ch.value) && !dateGrounded(c.jobId, ch.value, a.sources));
      if (ungrounded.length) return { status: "refused", reason: `Not grounded: ${ungrounded.map((u) => `${u.column}=${u.value}`).join(", ")} does not appear in any cited source (${a.sources.join(", ")}). Cite the mail or record that states this date, or leave the field empty and report "no date yet".` };
      const gated = a.changes.filter((ch: any) => (POLICY.protected[`${name.replace(".csv", "")}.${ch.column}`] || []).includes(ch.value));
      const args = { ...a, table: name };
      if (gated.length) return queueApproval(c, "update_record", args, `Sets a formal decision (${gated.map((g: any) => `${g.column} = ${g.value}`).join(", ")}) on ${a.key}`, `${name}#${a.key}: ${a.changes.map((ch: any) => `${ch.column}: "${row[ch.column]}" -> "${ch.value}"`).join("; ")}\nReason: ${a.reason}\nSources: ${a.sources.join(", ")}`, idemKey(["update_record", name, a.key, a.changes]));
      const r = await execute("update_record", args, "", c.jobId);
      return { ...(r.result as object), sources: a.sources };
    },
  },
  send_email: {
    kind: "gated",
    decl: {
      name: "send_email",
      description: "Send an email from the project manager's mailbox. Emails to people outside our company wait for the project manager's approval (you get an approval id back and should carry on with other work). Only addresses found in vendors.csv, contacts.csv or received mail can be used. One email per recipient per purpose: put every item for that recipient in one email. A follow_up needs an earlier email to the same address at least 3 days ago.",
      parameters: S({ to: str("one address"), subject: str(""), body: str("plain text, signed as the project manager"), related_ids: arr({ type: "string" }, "ids this email is about, e.g. [\"SUB-004\",\"SUB-012\"]"), intent: str("chase | follow_up | notify | request | reply | claim") }, ["to", "subject", "body", "related_ids", "intent"]),
    },
    run: async (a, c) => {
      const to = String(a.to).trim().toLowerCase();
      if (!knownAddresses().has(to)) return { status: "refused", reason: `${to} is not in vendors.csv, contacts.csv or any received mail. Do not guess addresses; ask the person if you need someone new.` };
      const related = [...(a.related_ids || [])].map(String).sort();
      const key = idemKey(["send_email", c.jobId, to, a.intent, related, a.intent === "follow_up" ? today() : ""]);
      const sentBefore = mails().filter((m) => m.folder === "sent" && m.to.toLowerCase() === to);
      const pendingSame = approvals().find((x) => x.idempotency_key === key && ["pending", "executing", "done"].includes(x.status)) || mails().find((m) => m.idempotency_key === key);
      if (pendingSame) return { status: "duplicate_blocked", reason: "The same email (recipient, purpose and items) is already sent or waiting for approval", existing: (pendingSame as any).id };
      const overlapping = approvals().find((x) => x.job_id === c.jobId && x.tool === "send_email" && x.status === "pending" && String(x.args.to).toLowerCase() === to);
      if (overlapping) return { status: "duplicate_blocked", reason: `An email to ${to} is already waiting for approval (${overlapping.id}). Put everything for this recipient in one email.`, existing: overlapping.id };
      if (a.intent === "follow_up") {
        const last = sentBefore.sort((x, y) => (x.date < y.date ? 1 : -1))[0];
        if (!last) return { status: "refused", reason: "follow_up needs an earlier email to this address; use intent chase" };
        const gap = diffDays(today(), last.date);
        if (gap < POLICY.followup_min_days) return { status: "refused", reason: `Last email to ${to} was ${gap} day(s) ago (mail:${last.id}); wait until ${addDays(last.date, POLICY.followup_min_days)}` };
      } else if (a.intent === "chase" && sentBefore.some((m) => (m.related || []).some((r) => related.includes(r)))) {
        return { status: "refused", reason: "This recipient was already chased about these items; use intent follow_up after 3 days" };
      }
      const args = { to, subject: a.subject, body: a.body, related_ids: related, intent: a.intent };
      if (isInternal(to)) { const r = await execute("send_email", args, key, c.jobId); return r.result; }
      return queueApproval(c, "send_email", args, `Email to an outside party (${to})`, `To: ${to}\nSubject: ${a.subject}\n\n${a.body}`, key);
    },
  },
  call_specialist: {
    kind: "specialist",
    decl: { name: "call_specialist", description: "Call a specialist agent (see list_sources for names and example input). Use schedule_impact for any question about schedule risk, receiving_check for deliveries against orders, spec_compliance for submittals against specs. Specialist answers carry their own sources and confidence: cite them, and check them against what you know.", parameters: S({ name: str("schedule_impact | receiving_check | spec_compliance"), input_json: str("input as a JSON object string") }, ["name", "input_json"]) },
    run: async (a) => {
      const s = SPECIALISTS[a.name];
      if (!s) throw new Error(`No specialist ${a.name}. Known: ${Object.keys(SPECIALISTS).join(", ")}`);
      let input: unknown;
      try { input = JSON.parse(a.input_json); } catch { throw new Error("input_json is not valid JSON"); }
      return s.run(input);
    },
  },
  update_plan: {
    kind: "control",
    decl: { name: "update_plan", description: "Write or revise your plan for this job. It is saved and shown to you at the start of every later session (you will not remember anything else). Keep steps short.", parameters: S({ steps: arr(S({ id: str("P1, P2..."), step: str(""), status: str("todo|doing|waiting|done|skipped") }, ["id", "step", "status"])) }, ["steps"]) },
    run: (a, c) => { const s = loadJob(c.jobId); s.plan = a.steps; saveJob(s); return { saved: a.steps.length }; },
  },
  add_note: {
    kind: "control",
    decl: { name: "add_note", description: "Save a fact you will need in later sessions (e.g. 'V08 has not replied to chase mail:M-0009 sent 2027-01-11'). Notes are shown to you at the start of every session.", parameters: S({ note: str("") }, ["note"]) },
    run: (a, c) => { const s = loadJob(c.jobId); s.notes.push(`[${today()}] ${a.note}`); saveJob(s); return { saved: true }; },
  },
  ask_human: {
    kind: "control",
    decl: { name: "ask_human", description: "Ask the project manager a question when you cannot proceed without a decision or information that is not in any source. The job pauses until they answer. Do not ask about things you can look up.", parameters: S({ question: str(""), options: arr({ type: "string" }, "optional choices") }, ["question"]) },
    run: (a, c) => {
      const q = questions(); const id = `Q-${String(q.length + 1).padStart(3, "0")}`;
      q.push({ id, job_id: c.jobId, question: a.question, options: a.options, status: "open", asked: today() }); saveQuestions(q);
      const s = loadJob(c.jobId); s.waits = [{ type: "answer", value: id }]; saveJob(s);
      c.endSession = { reason: `asked ${id}`, status: "needs_human" };
      return { question_id: id, status: "asked; this session ends" };
    },
  },
  wait_for: {
    kind: "control",
    decl: {
      name: "wait_for", description: "End this work session and sleep until something happens. You wake when ANY condition is met. Types: mail_from (an address), date (YYYY-MM-DD, e.g. when a follow-up becomes due), approval (value 'all' = all your pending approvals decided). Always include a date so a silent vendor cannot stall the job.",
      parameters: S({ conditions: arr(S({ type: str("mail_from|date|approval"), value: str("") }, ["type", "value"])), reason: str("") }, ["conditions", "reason"]),
    },
    run: (a, c) => {
      const waits: Wait[] = (a.conditions || []).filter((w: any) => ["mail_from", "date", "approval"].includes(w.type));
      for (const w of waits) if (w.type === "date" && (!isIsoDate(w.value) || w.value <= today())) throw new Error(`date must be YYYY-MM-DD after today (${today()})`);
      // A person who is asked to approve needs the findings behind the request: no sleeping on an approval without a report.
      const jj = journal(c.jobId);
      const needsDecision = approvals().some((x) => x.job_id === c.jobId && x.status === "pending" && x.tool !== "send_email");
      if (needsDecision && !jj.some((e) => e.type === "report_saved") && !jj.some((e) => e.type === "wait_refused")) {
        log(c.jobId, "wait_refused", { reason: "decision pending without a report" });
        return { status: "refused", reason: "The PM has a decision waiting and no report to base it on. Call finish with stage interim (findings, sources, your recommendation), then wait_for." };
      }
      if (!waits.some((w) => w.type === "date")) waits.push({ type: "date", value: addDays(today(), 3), note: "safety wake-up added by Foreman" });
      const s = loadJob(c.jobId); s.waits = waits; saveJob(s);
      c.endSession = { reason: a.reason, status: "waiting" };
      return { status: "sleeping", wake_on: waits };
    },
  },
  finish: {
    kind: "control",
    decl: {
      name: "finish",
      description: "Report to the PM with a structured report. stage final ends the job; stage interim saves a report now (e.g. risks known today) while you keep working on a job that is waiting for replies. Every finding must cite refs (table#key, docs/...#Lnn, mail:M-0001, or journal:<seq> for a specialist call) and carry a confidence 0-1; set needs_human when a person must decide. The report is machine-checked: unresolvable refs or unknown ids are sent back to you.",
      parameters: S({
        stage: str("final (job done; ends the job) or interim (a report now, while you keep tracking replies)"),
        summary: str("3-6 sentences for the project manager"),
        findings: arr(S({ item: str("id, e.g. SUB-001"), statement: str(""), category: str("e.g. late_submittal, no_response, shortage, deviation, info"), schedule_risk: str("high, medium, low or none - from the schedule_impact specialist when the job is about schedule; omit otherwise"), refs: arr({ type: "string" }), confidence: { type: "number" }, needs_human: { type: "boolean" } }, ["item", "statement", "category", "refs", "confidence", "needs_human"])),
        actions_taken: arr({ type: "string" }), open_items: arr({ type: "string" }),
      }, ["stage", "summary", "findings", "actions_taken", "open_items"]),
    },
    run: (a, c) => {
      const pending = approvals().filter((x) => x.job_id === c.jobId && x.status === "pending");
      const check = verifyReport(c.jobId, a);
      const s = loadJob(c.jobId);
      const j = journal(c.jobId);
      const lastSaved = Math.max(0, ...j.filter((e) => e.type === "report_saved").map((e) => e.seq));
      const tries = j.filter((e) => e.type === "report_rejected" && e.seq > lastSaved).length;
      if (!check.ok && tries < 2) { log(c.jobId, "report_rejected", { problems: check.problems }); return { status: "rejected", problems: check.problems, hint: "Fix the refs or remove claims you cannot source, then call finish again." }; }
      const interim = a.stage === "interim";
      if (!interim && !j.some((e) => e.type === "coverage_warned" && e.seq > lastSaved)) {
        // The final report is the whole job, not the last session: every item the job emailed about or changed must be in it.
        const touched = new Set<string>();
        for (const m of mails().filter((x) => x.folder === "sent" && x.job_id === c.jobId)) for (const id of (m.related as string[]) || []) touched.add(id);
        for (const e of j) { const d = e.data as any; if (e.type === "tool_result" && d.tool === "update_record" && d.args?.key) touched.add(d.args.key); }
        for (const x of approvals().filter((y) => y.job_id === c.jobId && y.tool === "update_record" && y.status !== "rejected")) touched.add(String(x.args.key));
        const text = JSON.stringify(a.findings || []);
        const missing = [...touched].filter((id) => !text.includes(id));
        if (missing.length) { log(c.jobId, "coverage_warned", { missing }); return { status: "incomplete", missing, hint: `The final report covers the whole job, not just this session. Add a finding for each of: ${missing.join(", ")} (what was asked, what came back, its current state and risk, with sources), then call finish again.` }; }
      }
      if (!interim && !j.some((e) => e.type === "open_threads_warned" && e.seq > lastSaved)) {
        // Outgoing emails from this job that nobody has answered yet (auto-replies don't count).
        const sent = mails().filter((m) => m.folder === "sent" && m.job_id === c.jobId && ["chase", "follow_up", "request", "claim"].includes(String(approvals().find((x) => x.idempotency_key === m.idempotency_key)?.args.intent || "")));
        const dom = (x: string) => x.toLowerCase().split("@")[1];
        const open = sent.filter((m) => !mails().some((r) => r.folder === "inbox" && !r.auto_reply && dom(r.from) === dom(m.to) && r.date >= m.date));
        // Hard rule: a silent recipient who has never been followed up, once a follow-up is due, blocks a final report.
        const notChased = [...new Set(open.map((m) => m.to.toLowerCase()))].filter((to) => {
          const mine = sent.filter((m) => m.to.toLowerCase() === to);
          return mine.length < 2 && diffDays(today(), mine[mine.length - 1].date) >= 3;
        });
        if (notChased.length) { log(c.jobId, "final_refused", { reason: "silent recipients never followed up", recipients: notChased }); return { status: "refused", reason: `No reply from ${notChased.join(", ")} and no follow-up sent although one is due. Send a follow-up (intent follow_up), finish with stage interim, and wait_for their reply with a date.` }; }
        if (open.length) {
          log(c.jobId, "open_threads_warned", { open: open.map((m) => m.id) });
          return { status: "check", unanswered: open.map((m) => ({ ref: `mail:${m.id}`, to: m.to, sent: m.date, about: m.related })), hint: "These emails have no reply yet. If the job needs their answers, call finish with stage interim and then wait_for (with a follow-up date). If you are sure the job is complete without them, call finish stage final again and say so in open_items." };
        }
      }
      s.report = { ...a, stage: interim ? "interim" : "final", verification: check, pending_approvals: pending.map((p) => p.id), finished_on: today() };
      saveJob(s);
      log(c.jobId, "report_saved", { stage: s.report && (s.report as any).stage, findings: a.findings?.length, verification_ok: check.ok });
      if (interim) return { status: "accepted", stage: "interim", verification: check, note: "Interim report saved for the PM. Keep working, then call wait_for for the replies you still expect." };
      c.endSession = { reason: "finished", status: pending.length ? "waiting" : "done" };
      if (pending.length) { s.waits = [{ type: "approval", value: "all" }]; saveJob(s); }
      return { status: "accepted", verification: check, note: pending.length ? `${pending.length} approvals still pending; job will wake when they are decided` : "job done" };
    },
  },
  withdraw_request: {
    kind: "control",
    decl: { name: "withdraw_request", description: "Withdraw one of your own actions that is still waiting for approval (e.g. it was a mistake, or you want to replace it with a combined or corrected version). Then send the corrected version if still needed.", parameters: S({ approval_id: str("AP-001"), reason: str("") }, ["approval_id", "reason"]) },
    run: (a, c) => {
      const all = approvals();
      const x = all.find((y) => y.id === a.approval_id && y.job_id === c.jobId);
      if (!x) throw new Error(`No approval ${a.approval_id} for this job`);
      if (x.status !== "pending") return { status: "refused", reason: `${x.id} is already ${x.status}` };
      x.status = "rejected"; x.decided_by = "Foreman (withdrawn)"; x.comment = a.reason; x.decided_at = today();
      saveApprovals(all);
      log(c.jobId, "approval_withdrawn", { approval_id: x.id, reason: a.reason });
      return { status: "withdrawn", approval_id: x.id };
    },
  },
};

function queueApproval(c: Ctx, tool: string, args: Record<string, unknown>, reason: string, preview: string, key: string) {
  const all = approvals();
  const id = `AP-${String(all.length + 1).padStart(3, "0")}`;
  all.push({ id, job_id: c.jobId, tool, args, reason, preview, idempotency_key: key, status: "pending", created: today() });
  saveApprovals(all);
  log(c.jobId, "approval_requested", { approval_id: id, tool, reason, idempotency_key: key, preview });
  return { status: "awaiting_approval", approval_id: id, note: "Queued for the project manager. Continue with other work; you will be told the decision." };
}

export const toolDecls = () => Object.values(TOOLS).map((t) => t.decl);
