// Dashboard: one page that shows jobs, plans, the approval queue, the live journal and the project records.
// The PM approves or rejects here. Work runs in this process; the page polls for changes.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, loadJob, jobIds, journal, approvals, questions, saveQuestions, today, table, mails, log, verifyJournal, project } from "./store.ts";
import { createJob, runSession } from "./agent.ts";
import { advanceDays, decide, recover, dueJobs } from "./world.ts";
import { MODE, MODELS } from "./llm.ts";
import { renderReport } from "./report.ts";

let busy = "";
const work: Promise<void>[] = [];
function background(label: string, fn: () => Promise<void>) {
  if (busy) throw new Error(`Busy: ${busy}`);
  busy = label;
  const p = fn().catch((e) => { lastError = (e as Error).message; }).finally(() => { busy = ""; });
  work.push(p);
}
let lastError = "";
async function runDue() {
  for (let i = 0; i < 20; i++) { const due = dueJobs(); if (!due.length) return; for (const d of due) await runSession(d.id, d.why); }
}

function state() {
  return {
    today: today(), project: project().name, model: MODE === "replay" ? "replay of recorded run" : MODELS.join(" → "), busy, lastError,
    jobs: jobIds().map((id) => { const s = loadJob(id); return { ...s, report_md: s.report ? renderReport(s) : "", journal_ok: verifyJournal(id).ok }; }),
    approvals: approvals(), questions: questions(),
    submittals: table("submittals"), deliveries: table("deliveries"), rfis: table("rfis"),
    mail: mails().slice().reverse(),
  };
}

export function serve(port: number) {
  recover().then(() => {
    createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://x");
      const send = (code: number, body: unknown, type = "application/json") => { res.writeHead(code, { "content-type": type }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
      try {
        if (req.method === "GET" && url.pathname === "/") return send(200, readFileSync(join(ROOT, "ui", "index.html"), "utf8"), "text/html; charset=utf-8");
        if (req.method === "GET" && url.pathname === "/api/state") return send(200, state());
        if (req.method === "GET" && url.pathname.startsWith("/api/journal/")) return send(200, journal(url.pathname.split("/").pop()!));
        if (req.method === "POST") {
          const body = await new Promise<any>((r) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => r(b ? JSON.parse(b) : {})); });
          if (url.pathname === "/api/job") { background("working on a new job", async () => { const s = createJob(String(body.goal)); await runSession(s.id, ["new job from the PM (dashboard)"]); await runDue(); }); return send(200, { ok: true }); }
          if (url.pathname === "/api/decide") {
            const by = String(body.by || "PM (dashboard)");
            background("executing approved actions", async () => { for (const id of body.ids as string[]) await decide(id, body.decision, by, body.comment || ""); await runDue(); });
            return send(200, { ok: true });
          }
          if (url.pathname === "/api/tick") { background("next day", async () => { advanceDays(1); await runDue(); }); return send(200, { ok: true }); }
          if (url.pathname === "/api/answer") {
            const q = questions(); const x = q.find((y) => y.id === body.id); if (!x) throw new Error("no such question");
            x.status = "answered"; x.answer = String(body.answer); x.answered_by = "PM (dashboard)"; saveQuestions(q);
            log(x.job_id, "human_answer", { question_id: x.id, answer: x.answer });
            background("continuing after your answer", runDue); return send(200, { ok: true });
          }
        }
        send(404, { error: "not found" });
      } catch (e) { send(400, { error: (e as Error).message }); }
    }).listen(port, () => console.log(`Foreman dashboard on http://localhost:${port}  (state: simulated ${today()})`));
  });
}
