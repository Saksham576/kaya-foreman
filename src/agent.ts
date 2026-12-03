// The agent loop. A job runs as a series of work sessions. Each session starts from a briefing rebuilt from disk
// (goal, saved plan and notes, what is already done according to the journal, what changed since last time), so the
// agent behaves the same whether the process stayed up or was killed and restarted. The model chooses tools; this
// code enforces the rules (approval gates, idempotency, no unknown addresses, report verification) and logs every step.
import { loadJob, saveJob, log, journal, mails, approvals, questions, today, project, newJobId, type JobState, type Entry } from "./store.ts";
import { generate, type Content, type Part } from "./llm.ts";
import { TOOLS, toolDecls, type Ctx } from "./tools.ts";
import { addDays, diffDays, weekday } from "./dates.ts";
import { isInternal } from "./world.ts";
import { review, type Step } from "./critic.ts";

const CRITIC = process.env.FOREMAN_CRITIC !== "off";

const MAX_STEPS = Number(process.env.FOREMAN_MAX_STEPS || 40);
const CRASH_AT = process.env.FOREMAN_CRASH?.match(/^step:(\d+)$/)?.[1];

export const SYSTEM = `You are Foreman, a general-purpose agent that does project-engineering jobs on a construction project for the project manager (PM). You get jobs in plain English, including kinds of job you have never seen. You act only through your tools.

How you work
- Work happens in sessions. Between sessions you remember only your saved plan, your notes and the briefing. Save anything you will need with update_plan and add_note.
- Start a new job with list_sources, then write a short plan with update_plan. Revise the plan as things change.
- Look things up; never assume. Never invent vendors, people, email addresses, ids, dates, quantities or documents. If something you need is not in any source, say so or ask_human.
- Use the specialists for expert work: schedule_impact for any schedule risk question, receiving_check for deliveries against orders, spec_compliance for submittals against specs. Check what they return against the sources; if they disagree with a source, say so and lower your confidence.
- Emails to people outside our company are held for the PM's approval automatically: just call send_email and carry on. Write one email per recipient that covers all of that recipient's items. Never repeat anything listed under ALREADY DONE or PENDING APPROVAL.
- Keep our records current: when a reply or document changes a fact (a submission date, a forecast date, a quantity), update the record and cite the mail or document.
- Formal decisions (approving or rejecting submittals, spending money, choosing new vendors) belong to people. Prepare them, recommend, cite, and let the gate or ask_human handle the decision.
- If the job needs replies or events that have not happened yet, wait_for them (mail_from for each sender you expect, plus a date for a follow-up 3 days after a chase). When you wake, handle what arrived, follow up with anyone silent, and keep going.
- Never make up a date, quantity or forecast. A forecast date comes from a source (a vendor's mail, a record) and you cite it; if there is none, say "no date yet" and, for schedule checks, leave new_date out so the specialist assumes today.
- If you queued an action by mistake, or want to merge or correct it, use withdraw_request and send the corrected version.
- Apply a job's conditions to every row: read_table gives days_past_<date column> for each row, so "more than a week late" means days_past_required_by > 7 (exactly 7 is not more than a week). List the matching ids in a note before acting, and act on each one.
- Write only values a table already uses (read_table lists allowed_values); a vendor saying they submitted means status Submitted with submitted_on set to the date they gave.
- In reports, state every deadline the PM must act by that a specialist or document gives (e.g. a claim deadline), with its source.
- In reports, give each finding a schedule_risk from the schedule_impact answer when the job asks about schedule risk.
- If the job asks you to keep going as things happen (e.g. "as vendors reply"), do not end it early: report what you know now with finish stage "interim", then wait_for the replies; finish with stage "final" once every reply is handled or a silent party has been followed up and reported.
- Apply date thresholds and status conditions with read_table filters (e.g. required_by lt <date>, status ne Approved), not by comparing dates in your head; then check each row you act on once more before acting.
- Interpret thresholds literally ("more than a week late" means 8 or more days after the required date).
- Finish with finish when the job is done, or done as far as it can be. Every finding cites refs (table.csv#key, docs/...#L12, mail:M-0001, or journal:<seq> for a specialist answer you got) and has a confidence from 0 to 1. Set needs_human when a person must decide or check something.
- Always respond with a tool call.`;

function summarizeDone(entries: Entry[]): { done: string[]; pending: string[]; rejected: string[] } {
  const done: string[] = [], pending: string[] = [], rejected: string[] = [];
  const ap = approvals();
  for (const e of entries) {
    const d = e.data as any;
    if (e.type === "action_executed" && d.tool === "send_email") {
      const a = ap.find((x) => x.id === d.approval_id);
      done.push(`${e.sim_date}: emailed ${a?.args.to} (${a?.args.intent}) about ${(a?.args.related_ids as string[] || []).join(", ")} - ${d.ok ? `sent as mail:${d.result?.mail_id}` : "FAILED: " + JSON.stringify(d.result)}, approved by ${d.approved_by}`);
    }
    if (e.type === "action_executed" && d.tool === "update_record") done.push(`${e.sim_date}: ${JSON.stringify(d.result)} (approved by ${d.approved_by})`);
    if (e.type === "tool_result" && d.tool === "update_record" && d.result?.status === "updated") done.push(`${e.sim_date}: updated ${d.result.ref} ${JSON.stringify(d.result.before)} -> ${JSON.stringify(d.result.after)}`);
    if (e.type === "tool_result" && d.tool === "send_email" && d.result?.status === "sent") done.push(`${e.sim_date}: emailed internal ${d.args?.to} as mail:${d.result.mail_id}`);
    if (e.type === "tool_result" && d.tool === "call_specialist") done.push(`${e.sim_date}: specialist ${d.args?.name} answered (cite as journal:${e.seq})`);
  }
  for (const a of ap.filter((x) => x.job_id === entries[0]?.data?.job_id || false)) void a;
  return { done, pending, rejected };
}

/** Emails this job sent that have had no real (non automatic) reply yet, and when a follow-up is allowed. */
function openThreads(jobId: string): string[] {
  const all = mails();
  const sent = all.filter((m) => m.folder === "sent" && m.job_id === jobId && !isInternal(m.to));
  const byTo = new Map<string, typeof sent>();
  for (const m of sent) byTo.set(m.to.toLowerCase(), [...(byTo.get(m.to.toLowerCase()) || []), m]);
  const out: string[] = [];
  for (const [to, list] of byTo) {
    const last = list[list.length - 1], first = list[0];
    const dom = to.split("@")[1];
    const replied = all.some((m) => m.folder === "inbox" && !m.auto_reply && m.date >= first.date && (m.from.toLowerCase() === to || m.from.toLowerCase().endsWith("@" + dom)));
    if (replied) continue;
    const ids = [...new Set(list.flatMap((m) => (m.related as string[]) || []))].join(", ");
    const auto = all.find((m) => m.folder === "inbox" && m.auto_reply && m.from.toLowerCase() === to);
    const days = diffDays(today(), last.date);
    out.push(`- ${to} about ${ids}: ${list.length} email(s), last mail:${last.id} on ${last.date} (${days} day(s) ago), no reply yet.${auto ? ` Automatic reply mail:${auto.id} - read it, it may name another address.` : ""} ${days >= 3 ? "A follow-up is due now." : `Follow-up allowed from ${addDays(last.date, 3)}.`}`);
  }
  return out;
}

function briefing(s: JobState, why: string[]): string {
  const entries = journal(s.id);
  const { done } = summarizeDone(entries);
  const ap = approvals().filter((a) => a.job_id === s.id);
  const newMail = mails().filter((m) => m.folder === "inbox" && !s.seen_mail.includes(m.id));
  const decided = ap.filter((a) => a.status !== "pending" && !entries.some((e) => e.type === "decision_seen" && (e.data as any).approval_id === a.id));
  const answers = questions().filter((q) => q.job_id === s.id && q.status === "answered");
  const t = today();
  return [
    `JOB ${s.id}: ${s.goal}`,
    `Project: ${project().name}. You work for ${project().user}. Our domain: ${project().our_domain}.`,
    `Today (simulated): ${t} (${weekday(t)}). Date helpers: 7 days ago = ${addDays(t, -7)}, 3 days ago = ${addDays(t, -3)}, in 3 days = ${addDays(t, 3)}, in 7 days = ${addDays(t, 7)}.`,
    `Session ${s.sessions}. Woken because: ${why.join("; ") || "new job"}.`,
    s.plan.length ? `YOUR PLAN:\n${s.plan.map((p) => `- [${p.status}] ${p.id} ${p.step}`).join("\n")}` : "YOUR PLAN: none yet.",
    s.notes.length ? `YOUR NOTES:\n${s.notes.map((n) => `- ${n}`).join("\n")}` : "",
    done.length ? `ALREADY DONE (from the journal - do not repeat):\n${done.map((d) => `- ${d}`).join("\n")}` : "ALREADY DONE: nothing yet.",
    ap.filter((a) => a.status === "pending").length ? `PENDING APPROVAL (waiting for the PM - do not resend):\n${ap.filter((a) => a.status === "pending").map((a) => `- ${a.id} ${a.tool} ${a.tool === "send_email" ? `to ${a.args.to} about ${(a.args.related_ids as string[]).join(", ")}` : JSON.stringify(a.args.changes)}`).join("\n")}` : "",
    decided.length ? `DECISIONS BY THE PM SINCE LAST SESSION:\n${decided.map((a) => `- ${a.id} ${a.status}${a.comment ? ` with comment: "${a.comment}"` : ""}${a.status === "rejected" ? " (not executed - adjust and, if still needed, send a revised version)" : ""}`).join("\n")}` : "",
    answers.length ? `ANSWERS FROM THE PM:\n${answers.map((q) => `- ${q.id} "${q.question}" -> "${q.answer}"`).join("\n")}` : "",
    (() => { const o = openThreads(s.id); return o.length ? `OPEN THREADS (sent by this job, no real reply yet - follow up when due, and do not report the job final while any is open without saying so):\n${o.join("\n")}` : ""; })(),
    newMail.length ? `NEW MAIL SINCE LAST SESSION:\n${newMail.map((m) => `- mail:${m.id} ${m.date} from ${m.from}: "${m.subject}"\n  ${m.body}${m.attachments?.length ? `\n  attachments: ${m.attachments.join(", ")}` : ""}`).join("\n")}` : "NEW MAIL SINCE LAST SESSION: none.",
  ].filter(Boolean).join("\n\n");
}

export function createJob(goal: string): JobState {
  const id = newJobId();
  const s: JobState = {
    id, goal, created: today(), status: "running", plan: [], notes: [], waits: [], sessions: 0, steps: 0,
    seen_mail: mails().filter((m) => m.folder === "inbox").map((m) => m.id),
    usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0, llm_calls: 0, llm_ms: 0 },
  };
  saveJob(s);
  log(id, "job_created", { job_id: id, goal });
  return s;
}

const clip = (v: unknown, n = 40000) => { const s = JSON.stringify(v); return s.length > n ? JSON.parse(JSON.stringify({ truncated: true, preview: s.slice(0, n) })) : v; };

export type Printer = (e: Entry) => void;

export async function runSession(jobId: string, why: string[], print: Printer = () => {}): Promise<JobState> {
  let s = loadJob(jobId);
  s.sessions += 1; s.in_session = true; s.status = "running"; saveJob(s);
  const brief = briefing(s, why);
  print(log(jobId, "session_start", { session: s.sessions, why, briefing: brief }));
  // Mark PM decisions as seen so the next briefing does not repeat them.
  for (const a of approvals().filter((x) => x.job_id === jobId && x.status !== "pending")) if (!journal(jobId).some((e) => e.type === "decision_seen" && (e.data as any).approval_id === a.id)) log(jobId, "decision_seen", { approval_id: a.id, status: a.status });
  const shownMail = mails().filter((m) => m.folder === "inbox").map((m) => m.id);
  const contents: Content[] = [{ role: "user", parts: [{ text: brief }] }];
  const ctx: Ctx = { jobId };
  let nudges = 0, sessionCalls = 0, reviewed = false;
  const steps: Step[] = [];
  for (let step = 1; step <= MAX_STEPS; step++) {
    const { parts, usage } = await generate({ system: SYSTEM, contents, tools: toolDecls(), label: `${jobId} s${s.sessions} step${step}` });
    s = loadJob(jobId);
    s.usage.input_tokens += usage.input_tokens; s.usage.output_tokens += usage.output_tokens; s.usage.cost_usd += usage.cost_usd; s.usage.llm_calls += 1; s.usage.llm_ms += usage.ms;
    saveJob(s);
    const thought = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join(" ").trim();
    log(jobId, "llm_call", { model: usage.model, input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cost_usd: +usage.cost_usd.toFixed(6), ms: usage.ms, replayed: usage.cached, ...(usage.fallback_reason ? { fallback_reason: usage.fallback_reason } : {}), ...(thought ? { said: thought.slice(0, 500) } : {}) });
    contents.push({ role: "model", parts });
    const calls = parts.filter((p) => p.functionCall);
    if (!calls.length) {
      if (++nudges > 2) break;
      contents.push({ role: "user", parts: [{ text: "Respond with a tool call. If the job is done call finish; if you are waiting for something call wait_for." }] });
      continue;
    }
    const responses: Part[] = [];
    for (const p of calls) {
      const { name, args, id } = p.functionCall!;
      const tool = TOOLS[name];
      if (CRASH_AT && Number(CRASH_AT) === ++sessionCalls) { console.error(`\n[simulated crash: process killed before tool call ${sessionCalls} of this session (${name}). Run "foreman resume" to recover.]`); process.exit(99); }
      print(log(jobId, "tool_call", { tool: name, kind: tool?.kind || "unknown", args }));
      // Before the session ends, a reviewer checks this session's work once.
      if (CRITIC && !reviewed && (name === "wait_for" || name === "finish") && steps.some((x) => ["send_email", "update_record", "call_specialist", "finish"].includes(x.tool))) {
        reviewed = true;
        try {
          const r = await review(s.goal, brief, steps);
          s = loadJob(jobId); s.usage.input_tokens += r.usage.input_tokens; s.usage.output_tokens += r.usage.output_tokens; s.usage.cost_usd += r.usage.cost_usd; s.usage.llm_calls += 1; s.usage.llm_ms += r.usage.ms; saveJob(s);
          print(log(jobId, "review", { issues: r.issues, model: r.usage.model, cost_usd: +r.usage.cost_usd.toFixed(6) }));
          if (r.issues.length) {
            const response = { status: "not_yet", reviewer_issues: r.issues, hint: "A reviewer checked this session's work against the data and raised these points. Check each one against the sources: fix the real ones (send what was missed, withdraw what was wrong, correct records), ignore any that are wrong. Then call this tool again." };
            print(log(jobId, "tool_result", { tool: name, args, result: response }));
            responses.push({ functionResponse: { name, response: { result: response }, ...(id ? { id } : {}) } });
            continue;
          }
        } catch (e) { log(jobId, "review", { error: (e as Error).message }); }
      }
      let result: unknown;
      try { result = tool ? await tool.run(args || {}, ctx) : { error: `No tool ${name}` }; }
      catch (e) { result = { error: (e as Error).message }; }
      s = loadJob(jobId); s.steps += 1; saveJob(s);
      const entry = log(jobId, "tool_result", { tool: name, args, result: clip(result) });
      print(entry);
      steps.push({ tool: name, args, result });
      const response = name === "call_specialist" ? { cite_as: `journal:${entry.seq}`, ...(result as object) } : result;
      responses.push({ functionResponse: { name, response: { result: clip(response, 12000) }, ...(id ? { id } : {}) } });
    }
    contents.push({ role: "user", parts: responses });
    if (ctx.endSession) break;
  }
  s = loadJob(jobId);
  s.in_session = false;
  s.seen_mail = [...new Set([...s.seen_mail, ...shownMail])];
  if (ctx.endSession) { s.status = ctx.endSession.status; s.last_session_end = ctx.endSession.reason; }
  else { s.status = "waiting"; s.waits = [{ type: "date", value: addDays(today(), 1), note: "step budget used up; continue tomorrow" }]; s.last_session_end = "step budget used up"; }
  saveJob(s);
  print(log(jobId, "session_end", { status: s.status, reason: s.last_session_end, waits: s.waits, usage: s.usage }));
  return s;
}
