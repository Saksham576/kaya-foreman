// Vertical agents ("specialists") Foreman calls when a step needs real expertise. Each takes structured input and
// returns the same envelope: a structured result, the exact sources it used, a confidence score and whether a person
// should decide. Two are deterministic code (schedule maths, receiving reconciliation) because arithmetic should not
// be left to a language model; one uses the model but has every quote it returns checked against the documents.
import { table, readDoc, today } from "./store.ts";
import { addDays, diffDays, isIsoDate } from "./dates.ts";
import { generateJson, type Usage } from "./llm.ts";
import { dateGrounded } from "./verify.ts";

export type SpecialistResult = {
  specialist: string; version: string; ok: boolean; result: unknown; sources: string[];
  confidence: number; needs_human: boolean; notes: string[]; usage?: Usage;
};

// ---------------------------------------------------------------- schedule_impact (critical path method)
type Act = { id: string; name: string; dur: number; preds: string[]; earliest: string; sub: string; target: string };
function loadSchedule(): Act[] {
  return table("schedule").rows.map((r) => ({
    id: r.activity_id, name: r.name, dur: Number(r.duration_days), preds: r.predecessors.split(" ").filter(Boolean),
    earliest: r.earliest_start, sub: r.linked_submittal, target: r.contract_target,
  }));
}
function forward(acts: Act[], override: Map<string, string>) {
  const by = new Map(acts.map((a) => [a.id, a]));
  const es = new Map<string, string>(), ef = new Map<string, string>();
  const visit = (a: Act): string => {
    if (ef.has(a.id)) return ef.get(a.id)!;
    let s = override.get(a.id) && override.get(a.id)! > (a.earliest || "") ? override.get(a.id)! : a.earliest || "1900-01-01";
    for (const p of a.preds) { const f = visit(by.get(p)!); if (f > s) s = f; }
    es.set(a.id, s); ef.set(a.id, addDays(s, a.dur));
    return ef.get(a.id)!;
  };
  acts.forEach(visit);
  return { es, ef };
}
/** Backward pass from each milestone's contract target: late start of every activity, hence total float. */
function backward(acts: Act[]) {
  const succ = new Map<string, string[]>();
  for (const a of acts) for (const p of a.preds) succ.set(p, [...(succ.get(p) || []), a.id]);
  const by = new Map(acts.map((a) => [a.id, a]));
  const ls = new Map<string, string>();
  const visit = (a: Act): string => {
    if (ls.has(a.id)) return ls.get(a.id)!;
    let lf = a.target || "9999-12-31";
    for (const s of succ.get(a.id) || []) { const v = visit(by.get(s)!); if (v < lf) lf = v; }
    const l = lf === "9999-12-31" ? lf : addDays(lf, -a.dur);
    ls.set(a.id, l);
    return l;
  };
  acts.forEach(visit);
  return ls;
}
function milestonesFor(acts: Act[], id: string): string[] {
  const succ = new Map<string, string[]>();
  for (const a of acts) for (const p of a.preds) succ.set(p, [...(succ.get(p) || []), a.id]);
  const out = new Set<string>(), stack = [id];
  while (stack.length) { const x = stack.pop()!; for (const s of succ.get(x) || []) { if (s.startsWith("MS-")) out.add(s); stack.push(s); } }
  return [...out];
}

export function scheduleImpact(input: { changes: { submittal_id?: string; activity_id?: string; new_date?: string; basis?: string }[] }): SpecialistResult {
  const acts = loadSchedule();
  const notes: string[] = [];
  const base = forward(acts, new Map());
  const ls = backward(acts);
  const sources = new Set<string>();
  const items: unknown[] = [];
  const all = new Map<string, string>();
  if (!Array.isArray(input?.changes) || !input.changes.length) return { specialist: "schedule_impact", version: "1.0", ok: false, result: { error: "changes[] is required: [{submittal_id or activity_id, new_date}]" }, sources: [], confidence: 0, needs_human: false, notes };
  for (let c of input.changes) {
    const act = c.activity_id ? acts.find((a) => a.id === c.activity_id) : acts.find((a) => a.sub === c.submittal_id);
    if (!act) { items.push({ input: c, error: `No schedule activity is linked to ${c.submittal_id || c.activity_id}` }); notes.push(`Unmatched: ${c.submittal_id || c.activity_id}`); continue; }
    // No date given: assume the item arrives today, the best case from here, and say so.
    const assumed = !c.new_date;
    if (assumed) c = { ...c, new_date: today() > (act.earliest || "") ? today() : act.earliest, basis: "assumed: arrives today (best case); every further day of delay counts against the float" };
    if (!isIsoDate(c.new_date)) { items.push({ input: c, error: "new_date must be YYYY-MM-DD" }); continue; }
    const whatIf = String(c.basis || "").trim().toLowerCase() === "what-if";
    if (!assumed && !whatIf && (!c.basis || !dateGrounded("", c.new_date!, String(c.basis).split(/[,\s]+/).filter(Boolean)))) {
      items.push({ input: c, error: `new_date ${c.new_date} for ${c.submittal_id || c.activity_id} is not stated in its basis (${c.basis || "none given"}). Give basis = the ref of a mail or record that contains this date, leave new_date out to assume the item arrives today, or set basis \"what-if\" only when the PM asked about a hypothetical date.` });
      notes.push(`Rejected an unsourced date for ${c.submittal_id || c.activity_id}`);
      continue;
    }
    sources.add(`schedule.csv#${act.id}`);
    if (c.submittal_id) sources.add(`submittals.csv#${c.submittal_id}`);
    const nd = c.new_date!;
    const one = forward(acts, new Map([[act.id, nd]]));
    const float = diffDays(ls.get(act.id)!, base.es.get(act.id)!);
    const delay = Math.max(0, diffDays(nd, base.es.get(act.id)!));
    all.set(act.id, nd);
    const ms = milestonesFor(acts, act.id).map((m) => {
      const mAct = acts.find((a) => a.id === m)!;
      sources.add(`schedule.csv#${m}`);
      const newF = one.ef.get(m)!;
      return { milestone: m, name: mAct.name, contract_target: mAct.target, baseline_forecast: base.ef.get(m), new_forecast: newF, slip_past_target_days: Math.max(0, diffDays(newF, mAct.target)) };
    });
    const worst = Math.max(0, ...ms.map((m) => m.slip_past_target_days));
    const left = float - delay;
    items.push({
      input: c, basis: c.basis || "given by caller", activity_id: act.id, activity: act.name, baseline_start: base.es.get(act.id), new_start: nd,
      latest_date_without_milestone_slip: addDays(base.es.get(act.id)!, float),
      delay_days: delay, total_float_days: float, float_left_days: left, milestones: ms,
      risk: worst > 0 ? "high" : left <= 5 ? "medium" : "low",
      explanation: worst > 0
        ? `${delay} days late against ${float} days of float: ${ms.filter((m) => m.slip_past_target_days > 0).map((m) => `${m.milestone} slips ${m.slip_past_target_days} days past ${m.contract_target}`).join("; ")}`
        : `${delay} days late, within ${float} days of float (${left} left)`,
    });
  }
  const combined = forward(acts, all);
  const combinedMs = acts.filter((a) => a.id.startsWith("MS-")).map((m) => ({ milestone: m.id, contract_target: m.target, new_forecast: combined.ef.get(m.id), slip_past_target_days: Math.max(0, diffDays(combined.ef.get(m.id)!, m.target)) }));
  return {
    specialist: "schedule_impact", version: "1.0", ok: true,
    result: { as_of: today(), method: "Critical path forward and backward pass on schedule.csv (calendar days, finish-to-start links)", items, all_changes_together: combinedMs },
    sources: [...sources], confidence: notes.length ? 0.7 : 0.95, needs_human: notes.length > 0,
    notes: [...notes, "Exact for the logic in schedule.csv; durations after the changed activity are assumed unchanged."],
  };
}

// ---------------------------------------------------------------- receiving_check
export function receivingCheck(input: { po_id: string; delivery_id: string; packing_slip_path?: string }): SpecialistResult {
  const po = table("purchase_orders").rows.filter((r) => r.po_id === input?.po_id);
  const rec = table("deliveries").rows.filter((r) => r.delivery_id === input?.delivery_id);
  if (!po.length || !rec.length) return { specialist: "receiving_check", version: "1.0", ok: false, result: { error: `Found ${po.length} PO lines for ${input?.po_id} and ${rec.length} receipt lines for ${input?.delivery_id}` }, sources: [], confidence: 0, needs_human: true, notes: [] };
  const slip = new Map<string, { qty: number; line: number }>();
  const sources = [...po.map((r) => `purchase_orders.csv#${r.po_line_id}`), ...rec.map((r) => `deliveries.csv#${r.receipt_line_id}`)];
  if (input.packing_slip_path) {
    try {
      const lines = readDoc(input.packing_slip_path).split("\n");
      lines.forEach((l, i) => { const m = l.match(/^\s*\d+\s+([A-Z0-9-]+)\s+.*?(\d+)\s*$/); if (m) slip.set(m[1], { qty: Number(m[2]), line: i + 1 }); });
      sources.push(`${input.packing_slip_path}`);
    } catch { /* slip optional */ }
  }
  const lines: unknown[] = [];
  const codes = new Set([...po.map((r) => r.item_code), ...rec.map((r) => r.item_code)]);
  for (const code of codes) {
    const p = po.find((r) => r.item_code === code), rr = rec.filter((r) => r.item_code === code);
    const received = rr.reduce((s, r) => s + Number(r.qty_received || 0), 0);
    const damaged = rr.reduce((s, r) => s + Number((r.receiving_note.match(/(\d+)\s+kits? bent|(\d+)\s+(?:units?|lengths?|kits?)\s+(?:damaged|unusable)/i) || []).slice(1).find(Boolean) || 0), 0);
    const ordered = p ? Number(p.qty_ordered) : 0;
    const s = slip.get(code);
    const issues: string[] = [];
    if (!p) issues.push(`not on ${input.po_id}: ${received} received`);
    else if (received < ordered) issues.push(`short ${ordered - received}`);
    else if (received > ordered) issues.push(`over ${received - ordered}`);
    if (damaged) issues.push(`damaged ${damaged}`);
    if (s && s.qty !== received) issues.push(`packing slip says ${s.qty} shipped, site counted ${received}`);
    lines.push({
      item_code: code, description: p?.description || rr[0]?.receiving_note || "", ordered, shipped_per_slip: s?.qty ?? null, received, damaged, usable: received - damaged,
      issues, status: issues.length ? "discrepancy" : "ok",
      refs: [...(p ? [`purchase_orders.csv#${p.po_line_id}`] : []), ...rr.map((r) => `deliveries.csv#${r.receipt_line_id}`), ...(s ? [`${input.packing_slip_path}#L${s.line}`] : [])],
    });
  }
  const recDate = rec[0].received_on;
  const slipText = input.packing_slip_path ? (() => { try { return readDoc(input.packing_slip_path!); } catch { return ""; } })() : "";
  const claimDays = Number((slipText.match(/within (\d+) days/) || [])[1] || 0);
  return {
    specialist: "receiving_check", version: "1.0", ok: true,
    result: { po_id: input.po_id, delivery_id: input.delivery_id, received_on: recDate, lines, claim_deadline: claimDays ? addDays(recDate, claimDays) : null },
    sources, confidence: 0.95, needs_human: false,
    notes: ["Matches by item code. Damage counts are read from the receiving note text; check the note if a number looks wrong."],
  };
}

// ---------------------------------------------------------------- spec_compliance (model + verbatim quote check)
type Verdict = { requirement_id: string; requirement: string; verdict: "complies" | "deviates" | "missing" | "unclear"; spec_quote: string; submittal_quote: string; reason: string; confidence: number };
const norm = (s: string) => s.replace(/\s+/g, " ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').trim().toLowerCase();
function lineOf(doc: string, quote: string): number | null {
  const q = norm(quote);
  if (!q) return null;
  const lines = doc.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const window = norm(lines.slice(i, i + 3).join(" "));
    if (window.includes(q)) return i + 1;
  }
  return null;
}
export async function specCompliance(input: { spec_path: string; submittal_path: string }): Promise<SpecialistResult> {
  let spec: string, sub: string;
  try { spec = readDoc(input.spec_path); sub = readDoc(input.submittal_path); }
  catch (e) { return { specialist: "spec_compliance", version: "1.0", ok: false, result: { error: (e as Error).message }, sources: [], confidence: 0, needs_human: true, notes: [] }; }
  const system = "You are a construction submittal reviewer. Compare a vendor submittal with a specification section, requirement by requirement. Quote both documents word for word. Never infer facts that are not written. If the submittal says nothing about a requirement, the verdict is \"missing\". If it offers an optional add-on or gateway to meet a requirement that it does not meet as submitted, that is \"deviates\". Return JSON only.";
  const prompt = `SPECIFICATION (${input.spec_path}):\n${spec}\n\nSUBMITTAL (${input.submittal_path}):\n${sub}\n\nReturn {"requirements":[{"requirement_id":"2.1.A","requirement":"short paraphrase","verdict":"complies|deviates|missing|unclear","spec_quote":"exact words from the spec","submittal_quote":"exact words from the submittal, empty if missing","reason":"one sentence with the numbers compared","confidence":0.0-1.0}]}. Include every lettered requirement in PART 2.`;
  const { value, usage } = await generateJson<{ requirements: Verdict[] }>(system, prompt, "spec_compliance");
  const notes: string[] = [];
  const reqs = (value.requirements || []).map((r) => {
    const sl = lineOf(spec, r.spec_quote), ul = r.submittal_quote ? lineOf(sub, r.submittal_quote) : null;
    const refs = [sl ? `${input.spec_path}#L${sl}` : null, ul ? `${input.submittal_path}#L${ul}` : null].filter(Boolean) as string[];
    let { verdict, confidence } = r;
    const problems: string[] = [];
    if (!sl) problems.push("spec quote not found word for word");
    if (r.submittal_quote && !ul) problems.push("submittal quote not found word for word");
    if (problems.length) { notes.push(`${r.requirement_id}: ${problems.join("; ")} - downgraded to unclear`); verdict = "unclear"; confidence = Math.min(confidence, 0.3); }
    return { ...r, verdict, confidence, refs, quote_check: problems.length ? "failed" : "passed" };
  });
  const count = (v: string) => reqs.filter((r) => r.verdict === v).length;
  const recommendation = count("deviates") || count("missing") ? "Revise and Resubmit" : count("unclear") ? "Needs reviewer" : "Approve";
  return {
    specialist: "spec_compliance", version: "1.0", ok: true,
    result: { spec: input.spec_path, submittal: input.submittal_path, requirements: reqs, summary: { complies: count("complies"), deviates: count("deviates"), missing: count("missing"), unclear: count("unclear") }, recommendation },
    sources: [input.spec_path, input.submittal_path], confidence: reqs.length ? Math.min(...reqs.map((r) => r.confidence)) : 0,
    needs_human: true, notes: [...notes, "A formal submittal decision belongs to the engineer of record; this is a recommendation with citations."], usage,
  };
}

export const SPECIALISTS: Record<string, { description: string; input: string; run: (input: any) => SpecialistResult | Promise<SpecialistResult> }> = {
  schedule_impact: {
    description: "Critical-path impact of late items. Input {changes:[{submittal_id or activity_id, new_date?, basis?}]}. new_date is the date the item will now arrive; give it ONLY if a source states it (basis = e.g. 'mail:M-0007'); omit it to assume the item arrives today (best case). Also returns latest_date_without_milestone_slip. Returns per item: delay, total float, float left, milestone slip past contract target, risk high/medium/low; plus all changes together.",
    input: '{"changes":[{"submittal_id":"SUB-001"},{"submittal_id":"SUB-004","new_date":"2027-01-20","basis":"mail:M-0009"}]}', run: scheduleImpact,
  },
  receiving_check: {
    description: "Reconciles a delivery against its purchase order (and the vendor packing slip if given): shortages, overages, damage, items not ordered, claim deadline. Input {po_id, delivery_id, packing_slip_path?}.",
    input: '{"po_id":"PO-2041","delivery_id":"DEL-0391","packing_slip_path":"docs/deliveries/DEL-0391_packing_slip.md"}', run: receivingCheck,
  },
  spec_compliance: {
    description: "Checks a vendor submittal document against a specification section requirement by requirement, with verbatim quotes from both (quotes are machine-checked). Input {spec_path, submittal_path} (paths under docs/).",
    input: '{"spec_path":"docs/specs/23_64_00_water_cooled_chillers.md","submittal_path":"docs/submittals/SUB-003_chiller_product_data.md"}', run: specCompliance,
  },
};
