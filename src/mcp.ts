// Foreman as an MCP server (stdio), so Amber or any MCP client can hand it jobs and call its specialists directly.
// By design there is no approve tool here: an agent on the other end of MCP cannot approve Foreman's gated actions.
// Approvals come only from a person, through the CLI or the dashboard.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ensureWorld, initWorld, loadJob, journal, approvals, questions, today, jobIds } from "./store.ts";
import { createJob, runSession } from "./agent.ts";
import { advanceDays, recover, dueJobs } from "./world.ts";
import { SPECIALISTS } from "./specialists.ts";
import { renderReport } from "./report.ts";

ensureWorld();
await recover();
const server = new McpServer({ name: "foreman", version: "0.1.0" });
const out = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }], structuredContent: v as Record<string, unknown> });

async function runDue() {
  for (let i = 0; i < 20; i++) { const due = dueJobs(); if (!due.length) return; for (const d of due) await runSession(d.id, d.why); }
}
function jobView(id: string) {
  const s = loadJob(id);
  if (!s) throw new Error(`No job ${id}`);
  return {
    job_id: s.id, goal: s.goal, status: s.status, today: today(), plan: s.plan, waiting_for: s.status === "done" ? [] : s.waits,
    pending_approvals: approvals().filter((a) => a.job_id === id && a.status === "pending").map((a) => ({ id: a.id, tool: a.tool, reason: a.reason, preview: a.preview })),
    open_questions: questions().filter((q) => q.job_id === id && q.status === "open"),
    report: s.report ?? null, usage: s.usage,
  };
}

server.registerTool("start_job", {
  title: "Give Foreman a job",
  description: "Start a construction project-engineering job in plain English (e.g. 'Chase every submittal more than a week late and tell me which put the schedule at risk'). Foreman plans and works until it finishes, needs approval, or must wait for replies. Returns status, plan, pending approvals (a person must approve them in the Foreman CLI or dashboard) and the report if any.",
  inputSchema: { goal: z.string().min(5) },
}, async ({ goal }) => { const s = createJob(goal); await runSession(s.id, ["new job via MCP"]); await runDue(); return out(jobView(s.id)); });

server.registerTool("job_status", { title: "Job status", description: "Status, plan, waits, pending approvals, questions, report and cost of a job.", inputSchema: { job_id: z.string() } },
  async ({ job_id }) => out(jobView(job_id)));

server.registerTool("list_jobs", { title: "List jobs", description: "All jobs with status.", inputSchema: {} },
  async () => out({ today: today(), jobs: jobIds().map((id) => { const s = loadJob(id); return { job_id: id, goal: s.goal, status: s.status }; }) }));

server.registerTool("job_report", { title: "Job report", description: "The job's verified report as markdown and JSON.", inputSchema: { job_id: z.string() } },
  async ({ job_id }) => { const s = loadJob(job_id); return out({ markdown: renderReport(s), report: s.report ?? null }); });

server.registerTool("job_log", { title: "Job journal", description: "The job's append-only, hash-chained journal: every model call, tool call, specialist call, approval and recovery.", inputSchema: { job_id: z.string(), since_seq: z.number().int().optional() } },
  async ({ job_id, since_seq }) => out({ entries: journal(job_id).filter((e) => e.seq > (since_seq ?? 0)) }));

server.registerTool("resume", { title: "Resume due jobs", description: "Run every job that has something to do (a reply arrived, approvals decided, a date reached, or it was interrupted).", inputSchema: {} },
  async () => { await runDue(); return out({ today: today(), jobs: jobIds().map((id) => ({ job_id: id, status: loadJob(id).status })) }); });

server.registerTool("advance_clock", { title: "Advance simulated days (sample project only)", description: "Move the simulated clock forward; vendor replies that fall due arrive and waiting jobs wake up.", inputSchema: { days: z.number().int().min(1).max(30) } },
  async ({ days }) => { const d = advanceDays(days); await runDue(); return out({ days: d, jobs: jobIds().map((id) => ({ job_id: id, status: loadJob(id).status })) }); });

server.registerTool("reset_sample_project", { title: "Reset the sample project", description: "Start over with a fresh copy of the sample project (Project Alpha). Deletes all jobs.", inputSchema: {} },
  async () => { initWorld(undefined, { force: true }); return out({ today: today() }); });

const shapes: Record<string, z.ZodRawShape> = {
  schedule_impact: { changes: z.array(z.object({ submittal_id: z.string().optional(), activity_id: z.string().optional(), new_date: z.string().optional(), basis: z.string().optional() })) },
  receiving_check: { po_id: z.string(), delivery_id: z.string(), packing_slip_path: z.string().optional() },
  spec_compliance: { spec_path: z.string(), submittal_path: z.string() },
};
for (const [name, s] of Object.entries(SPECIALISTS)) {
  server.registerTool(`specialist_${name}`, { title: `Specialist: ${name}`, description: s.description + " Returns {result, sources, confidence, needs_human}.", inputSchema: shapes[name] },
    async (input) => out(await s.run(input)));
}

await server.connect(new StdioServerTransport());
