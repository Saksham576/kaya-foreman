#!/usr/bin/env node
// foreman: command-line front end. Run `node src/cli.ts help`.
import { initWorld, ensureWorld, loadJob, jobIds, journal, approvals, questions, saveQuestions, today, verifyJournal, log, HOME, type Entry } from "./store.ts";
import { createJob, runSession } from "./agent.ts";
import { advanceDays, decide, recover, dueJobs, execute } from "./world.ts";
import { MODE, MODELS } from "./llm.ts";
import { renderReport } from "./report.ts";

const c = { dim: (s: string) => `\x1b[2m${s}\x1b[0m`, b: (s: string) => `\x1b[1m${s}\x1b[0m`, g: (s: string) => `\x1b[32m${s}\x1b[0m`, y: (s: string) => `\x1b[33m${s}\x1b[0m`, r: (s: string) => `\x1b[31m${s}\x1b[0m`, cy: (s: string) => `\x1b[36m${s}\x1b[0m`, m: (s: string) => `\x1b[35m${s}\x1b[0m` };
const short = (v: unknown, n = 140) => { const s = typeof v === "string" ? v : String(JSON.stringify(v) ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };

export function printEntry(e: Entry) {
  const d = e.data as any, tag = c.dim(`#${String(e.seq).padStart(3)} ${e.sim_date}`);
  switch (e.type) {
    case "session_start": console.log(`\n${tag} ${c.b(c.cy(`── session ${d.session}`))} ${c.dim(d.why.join("; "))}`); break;
    case "tool_call": {
      const icon = { read: "🔎", reversible: "✏️ ", gated: "✉️ ", specialist: "🧠", control: "📋" }[d.kind as string] || "•";
      const a = d.args || {};
      const what = d.tool === "read_table" ? `${a.table} ${a.filters?.length ? short(a.filters.map((f: any) => `${f.column} ${f.op} ${f.value}`).join(", "), 80) : ""}`
        : d.tool === "send_email" ? `to ${a.to} [${a.intent}] ${short(a.subject, 60)}`
        : d.tool === "call_specialist" ? `${a.name} ${short(a.input_json, 90)}`
        : d.tool === "update_record" ? `${a.table}#${a.key} ${short(a.changes?.map((x: any) => `${x.column}=${x.value}`).join(", "), 90)}`
        : d.tool === "update_plan" ? a.steps?.map((s: any) => `${s.id}:${s.status}`).join(" ")
        : short(a, 110);
      console.log(`${tag} ${icon} ${c.b(d.tool)} ${what}`);
      break;
    }
    case "tool_result": {
      const r = d.result || {};
      let s = "";
      if (r.error) s = c.r(`error: ${short(r.error, 120)}`);
      else if (d.tool === "send_email") s = r.status === "awaiting_approval" ? c.y(`held for approval ${r.approval_id}`) : r.status === "sent" ? c.g(`sent ${r.mail_id}`) : c.y(`${r.status}: ${short(r.reason, 110)}`);
      else if (d.tool === "call_specialist") s = r.ok ? c.m(`confidence ${r.confidence}${r.needs_human ? ", wants a human" : ""} · ${short((r.result?.items || r.result?.lines || r.result?.requirements || []).map((x: any) => x.risk ? `${x.input?.submittal_id || x.activity_id}:${x.risk}` : x.verdict ? `${x.requirement_id}:${x.verdict}` : x.item_code ? `${x.item_code}:${x.status}` : `${x.input?.submittal_id || x.submittal_id || "?"}:${x.error ? "no activity" : "n/a"}`).join(" "), 120)}`) : c.r(short(r.result, 120));
      else if (d.tool === "update_record") s = r.status === "awaiting_approval" ? c.y(`formal change held for approval ${r.approval_id}`) : r.ref ? c.g(`${r.ref} ${short(r.before)} → ${short(r.after)}`) : c.dim(short(r));
      else if (d.tool === "read_table") s = c.dim(`${r.count} rows`);
      else if (d.tool === "finish") s = r.status === "accepted" ? c.g(`report accepted (${r.verification?.checked_refs} refs checked)`) : c.r(`report sent back: ${short(r.problems, 140)}`);
      else if (d.tool === "wait_for") s = c.cy(`sleeping until ${r.wake_on?.map((w: any) => `${w.type}=${w.value}`).join(" or ")}`);
      else return;
      console.log(`${" ".repeat(18)}${c.dim("↳")} ${s}`);
      break;
    }
    case "review": console.log(`${tag} 🧐 ${c.b("reviewer")} ${d.error ? c.r(d.error) : d.issues.length ? c.y(`${d.issues.length} issue(s): ${short(d.issues.map((i: any) => i.issue).join(" | "), 220)}`) : c.g("no issues found")}`); break;
    case "session_end": console.log(`${tag} ${c.cy(`── ${d.status}`)} ${c.dim(`${d.reason} · ${d.usage.llm_calls} model calls, $${d.usage.cost_usd.toFixed(4)} so far`)}`); break;
    default: console.log(`${tag} ${c.dim(e.type)} ${c.dim(short(d, 140))}`);
  }
}

async function runDue(maxRounds = 20) {
  for (let i = 0; i < maxRounds; i++) {
    const due = dueJobs();
    if (!due.length) return;
    for (const d of due) await runSession(d.id, d.why, printEntry);
  }
}

function showApprovals() {
  const p = approvals().filter((a) => a.status === "pending");
  if (!p.length) { console.log(c.dim("No approvals waiting.")); return; }
  console.log(c.b(`\n${p.length} action(s) waiting for your approval:`));
  for (const a of p) console.log(`\n${c.y(a.id)} ${c.dim(`${a.job_id} · ${a.reason}`)}\n${a.preview.split("\n").map((l) => "   │ " + l).join("\n")}`);
  console.log(c.dim(`\nApprove: foreman approve <id|all>   Reject: foreman reject <id> "why"`));
}
function showQuestions() {
  for (const q of questions().filter((x) => x.status === "open")) console.log(`${c.y(q.id)} ${c.dim(q.job_id)} ${q.question}${q.options?.length ? c.dim(` [${q.options.join(" / ")}]`) : ""}\n   ${c.dim(`answer: foreman answer ${q.id} "..."`)}`);
}
function status() {
  console.log(`${c.b("Foreman")} · simulated date ${c.cy(today())} · model ${MODE === "replay" ? "replay (recorded answers)" : MODELS.join(" → ")} · state ${c.dim(HOME)}`);
  for (const id of jobIds()) {
    const s = loadJob(id);
    console.log(`\n${c.b(id)} ${s.status === "done" ? c.g(s.status) : c.y(s.status)} ${c.dim(`sessions ${s.sessions} · tool calls ${s.steps} · ${s.usage.llm_calls} model calls · ${s.usage.input_tokens + s.usage.output_tokens} tokens · $${s.usage.cost_usd.toFixed(4)}`)}\n  ${s.goal}`);
    for (const p of s.plan) console.log(`  ${p.status === "done" ? "✓" : p.status === "waiting" ? "…" : "·"} ${p.step} ${c.dim(p.status)}`);
    if (s.waits.length && s.status !== "done") console.log(c.dim(`  waiting for: ${s.waits.map((w) => `${w.type} ${w.value}`).join(" or ")}`));
  }
  showApprovals(); showQuestions();
}

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string) => { const i = rest.indexOf(name); if (i < 0) return undefined; const v = rest[i + 1]; rest.splice(i, 2); return v; };

async function main() {
  if (cmd !== "init" && cmd !== "reset" && cmd !== "help" && cmd !== "mcp" && cmd) { ensureWorld(); const notes = await recover(); for (const n of notes) console.log(c.y(`recovered: ${n}`)); }
  switch (cmd) {
    case "init": case "reset": initWorld(undefined, { force: true }); console.log(`Fresh copy of Project Alpha in ${HOME}. Simulated date ${today()}.`); break;
    case "job": {
      const goal = rest.join(" ").trim();
      if (!goal) throw new Error('Usage: foreman job "what you want done"');
      const s = createJob(goal);
      console.log(`${c.b(s.id)} ${goal}`);
      await runSession(s.id, ["new job from the PM"], printEntry);
      await runDue();
      showApprovals(); showQuestions();
      const done = loadJob(s.id); if (done.report) console.log("\n" + renderReport(done));
      break;
    }
    case "resume": case "run": await runDue(); showApprovals(); showQuestions(); break;
    case "tick": case "advance": {
      const n = Number(rest[0] || 1);
      for (let i = 0; i < n; i++) {
        const [day] = advanceDays(1);
        console.log(c.b(c.cy(`\n═══ ${day.date} ═══`)) + (day.delivered.length ? ` ${day.delivered.length} new mail: ${day.delivered.join(", ")}` : c.dim(" no new mail")));
        await runDue();
      }
      showApprovals(); showQuestions();
      break;
    }
    case "approvals": showApprovals(); break;
    case "approve": {
      const by = flag("--as") || "PM";
      const ids = rest[0] === "all" ? approvals().filter((a) => a.status === "pending").map((a) => a.id)
        : rest[0] === "all-sends" ? approvals().filter((a) => a.status === "pending" && a.tool === "send_email").map((a) => a.id)
        : rest.filter((r) => r !== "--no-run");
      for (const id of ids) { const a = await decide(id, "approve", by); console.log(`${c.g("approved")} ${id} → ${a.status} ${c.dim(short(a.result))}`); }
      if (!rest.includes("--no-run")) await runDue();
      showApprovals(); showQuestions();
      break;
    }
    case "reject": { const [id, ...why] = rest; await decide(id, "reject", flag("--as") || "PM", why.join(" ")); console.log(`${c.r("rejected")} ${id}`); await runDue(); showApprovals(); break; }
    case "answer": {
      const [id, ...ans] = rest; const q = questions(); const x = q.find((y) => y.id === id);
      if (!x) throw new Error(`No question ${id}`);
      x.status = "answered"; x.answer = ans.join(" "); x.answered_by = "PM"; saveQuestions(q);
      log(x.job_id, "human_answer", { question_id: id, answer: x.answer });
      await runDue(); showApprovals(); showQuestions(); break;
    }
    case "status": status(); break;
    case "log": { const id = rest[0] || jobIds().at(-1)!; for (const e of journal(id)) printEntry(e); break; }
    case "report": { const id = rest[0] || jobIds().at(-1)!; const s = loadJob(id); console.log(s.report ? renderReport(s) : "No report yet."); break; }
    case "verify": for (const id of jobIds()) { const v = verifyJournal(id); console.log(`${id} journal ${v.ok ? c.g("intact") : c.r(`BROKEN at entry ${v.broken_at}`)} (${v.entries} entries, hash-chained)`); } break;
    case "undo": {
      const [id, seq] = rest;
      const e = journal(id).find((x) => x.seq === Number(seq));
      const r = (e?.data as any)?.result;
      if (!e || e.type !== "tool_result" || (e.data as any).tool !== "update_record" || r?.status !== "updated") throw new Error("Give a journal entry that is an update_record result");
      const [table, key] = r.ref.split("#");
      const back = await execute("update_record", { table, key, changes: Object.entries(r.before).map(([column, value]) => ({ column, value })) }, "", id);
      log(id, "undo", { of: Number(seq), result: back.result, by: "PM" });
      console.log(c.g(`Undone: ${r.ref} restored to ${JSON.stringify(r.before)}`));
      break;
    }
    case "serve": { const { serve } = await import("./server.ts"); serve(Number(flag("--port") || 4600)); return; }
    case "mcp": { await import("./mcp.ts"); return; }
    default:
      console.log(`foreman - a general construction agent with approval gates, a hash-chained journal and restartable jobs

  foreman reset                      fresh copy of the sample project (Project Alpha)
  foreman job "<what you want>"      give Foreman a job in plain English
  foreman status                     jobs, plans, waits, approvals, questions
  foreman approvals                  actions waiting for you
  foreman approve <id|all> [--as X]  approve (the action runs now)
  foreman reject <id> "why"          reject with a comment the agent will read
  foreman answer <Q-id> "text"       answer a question the agent asked
  foreman tick [days]                move the simulated clock; replies arrive, jobs wake up
  foreman resume                     continue any job that has work to do (after a crash, too)
  foreman log [job]                  the job's journal as a timeline
  foreman report [job]               the job's final report
  foreman verify                     check every journal's hash chain
  foreman undo <job> <seq>           revert a record update
  foreman serve [--port 4600]        dashboard in the browser
  foreman mcp                        run as an MCP server on stdio (for Amber or any MCP client)`);
  }
}
main().catch((e) => { console.error(c.r(`Error: ${e.message}`)); if (process.env.FOREMAN_DEBUG) console.error(e.stack); process.exit(1); });
