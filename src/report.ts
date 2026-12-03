// Turns a job's structured report into the short markdown the PM reads.
import type { JobState } from "./store.ts";

const list = (x: unknown): string[] => (Array.isArray(x) ? x.map(String) : x ? [String(x)] : []);

export function renderReport(s: JobState): string {
  const r = s.report as any;
  if (!r) return "No report yet.";
  const v = r.verification || {};
  const lines = [
    `# ${s.id} report (${r.finished_on})`,
    `**Job:** ${s.goal}`,
    "",
    r.summary,
    "",
    "| Item | Finding | Category | Confidence | Needs you | Sources |",
    "|---|---|---|---|---|---|",
    ...(r.findings || []).map((f: any) => `| ${f.item} | ${String(f.statement).replace(/\|/g, "/")} | ${f.category} | ${Number(f.confidence).toFixed(2)} | ${f.needs_human ? "yes" : ""} | ${(f.refs || []).join(", ")} |`),
    "",
    list(r.actions_taken).length ? `**Actions taken**\n${list(r.actions_taken).map((a) => `- ${a}`).join("\n")}` : "",
    list(r.open_items).length ? `**Open items**\n${list(r.open_items).map((a) => `- ${a}`).join("\n")}` : "",
    r.pending_approvals?.length ? `**Waiting for your approval:** ${r.pending_approvals.join(", ")}` : "",
    `_Verification: ${v.ok ? "all" : "NOT all"} ${v.checked_refs} source refs and ${v.checked_ids} ids resolved${v.problems?.length ? `; problems: ${v.problems.join("; ")}` : ""}. Cost so far: ${s.usage.llm_calls} model calls, ${s.usage.input_tokens + s.usage.output_tokens} tokens, $${s.usage.cost_usd.toFixed(4)}._`,
  ];
  return lines.filter((l) => l !== "").join("\n");
}
