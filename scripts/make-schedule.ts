// Builds projects/alpha/tables/schedule.csv, the sample critical-path schedule.
// The schedule is self-made: chains follow the usual submittal -> review -> fabricate -> deliver -> install -> test
// sequence for a data hall fit-out. Fabrication durations are solved so each chain has a chosen amount of float
// against the contract milestone, which makes the "is this late item a schedule risk?" question non-trivial.
// Run: node scripts/make-schedule.ts
import { writeFileSync } from "node:fs";
import { addDays, diffDays } from "../src/dates.ts";
import { toCsv } from "../src/csv.ts";

type Act = { id: string; name: string; dur: number; preds: string[]; start?: string; sub?: string; target?: string };

const ENERGIZE = "2027-05-14";
const IST = "2027-06-11";

// [chain, review start (= submittal required_by), desired float to its milestone target]
const acts: Act[] = [
  { id: "A-020", name: "Cable tray installation (complete)", dur: 0, preds: [], start: "2026-12-01", sub: "SUB-008" },
  { id: "A-110", name: "Review MSB shop drawings", dur: 14, preds: [], start: "2026-12-21", sub: "SUB-001" },
  { id: "A-120", name: "Fabricate main switchboards", dur: 0, preds: ["A-110"] },
  { id: "A-130", name: "Deliver main switchboards", dur: 7, preds: ["A-120"] },
  { id: "A-140", name: "Install main switchboards", dur: 14, preds: ["A-130"] },
  { id: "A-150", name: "Terminate and test main switchboards", dur: 10, preds: ["A-140"] },
  { id: "A-210", name: "Review generator shop drawings", dur: 14, preds: [], start: "2026-12-28", sub: "SUB-004" },
  { id: "A-220", name: "Manufacture generators", dur: 0, preds: ["A-210"] },
  { id: "A-230", name: "Deliver generators", dur: 5, preds: ["A-220"] },
  { id: "A-240", name: "Set and connect generators", dur: 10, preds: ["A-230"] },
  { id: "A-260", name: "Review fuel system shop drawings", dur: 10, preds: [], start: "2027-01-03", sub: "SUB-012" },
  { id: "A-270", name: "Install fuel system", dur: 21, preds: ["A-260"] },
  { id: "A-250", name: "Generator load bank test", dur: 3, preds: ["A-240", "A-270"] },
  { id: "A-310", name: "Review chiller product data", dur: 14, preds: [], start: "2027-01-08", sub: "SUB-003" },
  { id: "A-320", name: "Manufacture chillers", dur: 0, preds: ["A-310"] },
  { id: "A-330", name: "Set and pipe chillers", dur: 10, preds: ["A-320"] },
  { id: "A-410", name: "Review busway shop drawings", dur: 14, preds: [], start: "2027-01-04", sub: "SUB-005" },
  { id: "A-420", name: "Fabricate busway", dur: 0, preds: ["A-410"] },
  { id: "A-430", name: "Install busway", dur: 14, preds: ["A-420"] },
  { id: "A-510", name: "Review UPS resubmission", dur: 14, preds: [], start: "2026-12-30", sub: "SUB-006" },
  { id: "A-520", name: "Manufacture UPS modules", dur: 0, preds: ["A-510"] },
  { id: "A-530", name: "Deliver and install UPS", dur: 14, preds: ["A-520"] },
  { id: "A-610", name: "Review pre-action shop drawings", dur: 21, preds: [], start: "2026-12-23", sub: "SUB-007" },
  { id: "A-620", name: "Fabricate, deliver and install pre-action sprinklers", dur: 0, preds: ["A-610"] },
  { id: "A-630", name: "Test pre-action system", dur: 7, preds: ["A-620"] },
  { id: "A-710", name: "Review BMS points list", dur: 14, preds: [], start: "2027-01-02", sub: "SUB-009" },
  { id: "A-720", name: "Program and install BMS", dur: 0, preds: ["A-710"] },
  { id: "A-730", name: "BMS point-to-point checks", dur: 10, preds: ["A-720"] },
  { id: "A-810", name: "Review door hardware schedule", dur: 10, preds: [], start: "2026-12-18", sub: "SUB-010" },
  { id: "A-820", name: "Procure door hardware", dur: 0, preds: ["A-810"] },
  { id: "A-830", name: "Install door hardware", dur: 14, preds: ["A-820"] },
  { id: "A-910", name: "Review lighting product data", dur: 10, preds: [], start: "2027-01-20", sub: "SUB-011" },
  { id: "A-920", name: "Install lighting", dur: 30, preds: ["A-910"] },
  { id: "MS-ENERGIZE", name: "Milestone: Data Hall 2 energized", dur: 0, preds: ["A-150", "A-250", "A-530", "A-430"], target: ENERGIZE },
  { id: "A-950", name: "Integrated systems test preparation", dur: 14, preds: ["MS-ENERGIZE"] },
  { id: "MS-IST", name: "Milestone: integrated systems test complete", dur: 0, preds: ["A-950", "A-630", "A-730", "A-830", "A-920", "A-330"], target: IST },
];

// Solve the zero-duration fabrication activities so each chain finishes `float` days before its milestone target.
const solve: [string, string, number][] = [
  ["A-120", ENERGIZE, 7], ["A-220", ENERGIZE, 5], ["A-420", ENERGIZE, 25], ["A-520", ENERGIZE, 20],
  ["A-620", IST, 30], ["A-720", IST, 10], ["A-820", IST, 45], ["A-320", IST, 15],
];
const byId = new Map(acts.map((a) => [a.id, a]));
function chainAfter(id: string): Act[] {
  const out: Act[] = [];
  let cur = acts.find((a) => a.preds.includes(id) && !a.id.startsWith("MS-"));
  while (cur) { out.push(cur); cur = acts.find((a) => a.preds.includes(cur!.id) && !a.id.startsWith("MS-")); }
  return out;
}
for (const [id, target, float] of solve) {
  const a = byId.get(id)!;
  const review = byId.get(a.preds[0])!;
  const reviewEnd = addDays(review.start!, review.dur);
  const rest = chainAfter(id).reduce((s, x) => s + x.dur, 0);
  a.dur = diffDays(addDays(target, -float), reviewEnd) - rest;
}

// Forward pass.
const es = new Map<string, string>(), ef = new Map<string, string>();
function pass(a: Act): string {
  if (ef.has(a.id)) return ef.get(a.id)!;
  let s = a.start || "2026-12-01";
  for (const p of a.preds) { const f = pass(byId.get(p)!); if (f > s) s = f; }
  es.set(a.id, s); ef.set(a.id, addDays(s, a.dur));
  return ef.get(a.id)!;
}
acts.forEach(pass);

const rows = acts.map((a) => ({
  activity_id: a.id, name: a.name, duration_days: String(a.dur), predecessors: a.preds.join(" "),
  earliest_start: a.start || "", linked_submittal: a.sub || "",
  baseline_start: es.get(a.id)!, baseline_finish: ef.get(a.id)!, contract_target: a.target || "",
}));
writeFileSync(new URL("../projects/alpha/tables/schedule.csv", import.meta.url), toCsv(rows));
for (const r of rows) console.log(r.activity_id.padEnd(12), r.baseline_start, r.baseline_finish, r.duration_days.padStart(4), r.contract_target);
