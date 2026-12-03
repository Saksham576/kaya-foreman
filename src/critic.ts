// Reviewer: before a work session ends, a second model call reads the job, the data the agent saw and what it did,
// and lists concrete mistakes (items missed, wrong items acted on, numbers that do not match the data, duplicates).
// The agent gets the list once per session and decides what to fix. This catches the most common failure of a
// single pass: silently skipping one row of many.
import { generateJson, type Usage } from "./llm.ts";

export type Step = { tool: string; args: unknown; result: unknown };

const SYSTEM = `You are a strict reviewer checking an AI agent's work on a construction project job before it reaches the project manager.
You see the job, the briefing the agent got, and every tool call it made in this session with the results.
List only concrete mistakes you can prove from the data shown:
- items the job covers that the agent did not act on, or acted on wrongly (apply the job's conditions literally to every row),
- actions on items the job does not cover,
- dates, quantities or statuses in its actions or records that do not match the data,
- duplicate actions, or facts stated without a source,
- any date in a report, email or record that no mail or row shown here states (a forecast nobody gave is a made-up fact),
- people the agent emailed who have not replied and were not followed up once a follow-up was due (see OPEN THREADS),
- a record marked as chased while the email is still only waiting for approval.
Approvals pending with the PM are normal, not mistakes. Waiting for replies is normal. Do not suggest style changes.
Return JSON {"issues":[{"issue":"...","evidence":"the row, mail or result that shows it"}]} and an empty list if the work is right.`;

const cut = (v: unknown, n: number) => { const s = JSON.stringify(v); return s.length > n ? s.slice(0, n) + "…" : s; };

export async function review(goal: string, briefing: string, steps: Step[]): Promise<{ issues: { issue: string; evidence: string }[]; usage: Usage }> {
  const transcript = steps.map((s, i) => `${i + 1}. ${s.tool}(${cut(s.args, 1500)})\n   -> ${cut(s.result, s.tool === "read_table" || s.tool === "search_mail" ? 6000 : 2500)}`).join("\n");
  const prompt = `JOB: ${goal}\n\nBRIEFING THE AGENT GOT:\n${briefing}\n\nTOOL CALLS THIS SESSION:\n${transcript.slice(-70_000)}`;
  const { value, usage } = await generateJson<{ issues: { issue: string; evidence: string }[] }>(SYSTEM, prompt, "critic");
  return { issues: Array.isArray(value?.issues) ? value.issues.slice(0, 8) : [], usage };
}
