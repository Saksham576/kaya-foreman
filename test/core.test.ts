// Deterministic tests: no model calls. Run with `npm test`.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FOREMAN_HOME = mkdtempSync(join(tmpdir(), "foreman-test-"));
process.env.FOREMAN_LLM = "replay";
const store = await import("../src/store.ts");
const { scheduleImpact, receivingCheck } = await import("../src/specialists.ts");
const { TOOLS } = await import("../src/tools.ts");
const { verifyReport, resolveRef } = await import("../src/verify.ts");
const { createJob } = await import("../src/agent.ts");
const world = await import("../src/world.ts");
const { addDays } = await import("../src/dates.ts");

before(() => store.initWorld(undefined, { force: true }));

test("schedule_impact: late items against float, with milestone slips", () => {
  const r = scheduleImpact({ changes: [
    { submittal_id: "SUB-001", new_date: "2027-01-25", basis: "what-if" },
    { submittal_id: "SUB-012", new_date: "2027-01-22", basis: "what-if" },
    { submittal_id: "SUB-006", new_date: "2027-01-15", basis: "what-if" },
  ] });
  const items = (r.result as any).items;
  assert.equal(items[0].delay_days, 35); assert.equal(items[0].total_float_days, 7); assert.equal(items[0].risk, "high");
  assert.equal(items[0].milestones.find((m: any) => m.milestone === "MS-ENERGIZE").slip_past_target_days, 28);
  assert.equal(items[1].risk, "low");      // fuel system: lots of float
  assert.equal(items[2].risk, "medium");   // UPS: 16 days late, 20 float, 4 left
  assert.ok(r.sources.includes("schedule.csv#A-110"));
});

test("schedule_impact: no date given means 'arrives today' and says so", () => {
  const r = scheduleImpact({ changes: [{ submittal_id: "SUB-004" }] });
  const it = (r.result as any).items[0];
  assert.equal(it.new_start, store.today());
  assert.match(it.basis, /assumed/);
});

test("schedule_impact: unknown id is flagged, not guessed", () => {
  const r = scheduleImpact({ changes: [{ submittal_id: "SUB-999", new_date: "2027-01-20", basis: "what-if" }] });
  assert.equal(r.needs_human, true);
  assert.match(JSON.stringify(r.result), /No schedule activity/);
});

test("receiving_check: shortage, damage, unordered item, slip mismatch, claim deadline", () => {
  const r = receivingCheck({ po_id: "PO-2041", delivery_id: "DEL-0391", packing_slip_path: "docs/deliveries/DEL-0391_packing_slip.md" });
  const lines = Object.fromEntries((r.result as any).lines.map((l: any) => [l.item_code, l]));
  assert.deepEqual(lines["LT-600-3"].issues, ["short 8", "packing slip says 80 shipped, site counted 72"]);
  assert.equal(lines["SPL-KIT"].damaged, 24);
  assert.match(lines["HB45-300"].issues[0], /not on PO-2041/);
  assert.equal(lines["LT-300-3"].status, "ok");
  assert.equal((r.result as any).claim_deadline, "2027-01-15");
});

test("verifier rejects invented refs, ids and addresses", () => {
  const job = createJob("test job");
  assert.equal(resolveRef(job.id, "submittals.csv#SUB-001"), null);
  assert.ok(resolveRef(job.id, "submittals.csv#SUB-404"));
  assert.ok(resolveRef(job.id, "mail:M-9999"));
  const v = verifyReport(job.id, { findings: [{ item: "SUB-001", statement: "Ask Acme Corp (sales@acme-made-up.example) about SUB-777", refs: ["submittals.csv#SUB-001"], confidence: 0.9, needs_human: false }] });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.includes("SUB-777")));
  assert.ok(v.problems.some((p) => p.includes("acme-made-up")));
});

test("send_email: gated, refuses unknown addresses, blocks duplicates, enforces follow-up spacing", async () => {
  const job = createJob("chase test");
  const ctx = { jobId: job.id };
  const send = (a: any) => TOOLS.send_email.run(a, ctx) as Promise<any>;
  const r1 = await send({ to: "nobody@invented.example", subject: "x", body: "x", related_ids: ["SUB-001"], intent: "chase" });
  assert.equal(r1.status, "refused");
  const r2 = await send({ to: "projects@northwind-switchgear.example", subject: "Chase", body: "SUB-001 please", related_ids: ["SUB-001"], intent: "chase" });
  assert.equal(r2.status, "awaiting_approval");
  const r3 = await send({ to: "projects@northwind-switchgear.example", subject: "Chase again", body: "again", related_ids: ["SUB-001"], intent: "chase" });
  assert.equal(r3.status, "duplicate_blocked");
  const done = await world.decide(r2.approval_id, "approve", "test");
  assert.equal(done.status, "done");
  const r4 = await send({ to: "projects@northwind-switchgear.example", subject: "Chase", body: "x", related_ids: ["SUB-001"], intent: "follow_up" });
  assert.equal(r4.status, "refused"); // too soon
});

test("approved email is never sent twice, even if executed again after a crash", async () => {
  const job = createJob("idempotency test");
  const args = { to: "apps@larkspur-ups.example", subject: "s", body: "b", related_ids: ["SUB-006"], intent: "chase" };
  const a = await world.execute("send_email", args, "fixed-key-1", job.id);
  const b = await world.execute("send_email", args, "fixed-key-1", job.id);
  assert.equal((b.result as any).status, "already_sent");
  assert.equal(store.mails().filter((m) => m.idempotency_key === "fixed-key-1").length, 1);
  assert.ok((a.result as any).mail_id);
});

test("formal status changes go to the approval gate", async () => {
  const job = createJob("gate test");
  const r: any = await TOOLS.update_record.run({ table: "submittals.csv", key: "SUB-003", changes: [{ column: "status", value: "Revise and Resubmit" }], reason: "spec deviations", sources: ["docs/submittals/SUB-003_chiller_product_data.md"] }, { jobId: job.id });
  assert.equal(r.status, "awaiting_approval");
  assert.equal(store.table("submittals").rows.find((x) => x.submittal_id === "SUB-003")!.status, "Submitted");
});

const gateChiller = (jobId: string) => TOOLS.update_record.run({ table: "submittals.csv", key: "SUB-003", changes: [{ column: "status", value: "Revise and Resubmit" }], reason: "spec deviations", sources: ["docs/submittals/SUB-003_chiller_product_data.md"] }, { jobId }) as Promise<any>;

test("wait_for: refuses once to sleep on a pending decision with no report", async () => {
  const job = createJob("decision wait test");
  const ctx: any = { jobId: job.id };
  assert.equal((await gateChiller(job.id)).status, "awaiting_approval");
  const wait = () => TOOLS.wait_for.run({ conditions: [{ type: "approval", value: "all" }, { type: "date", value: addDays(store.today(), 2) }], reason: "waiting on PM" }, ctx) as any;
  const first = await wait();
  assert.equal(first.status, "refused");
  assert.match(first.reason, /finish with stage interim/);
  assert.equal(ctx.endSession, undefined);
  const second = await wait(); // refused only once: the agent is nudged, never stuck
  assert.equal(second.status, "sleeping");
  assert.equal(ctx.endSession.status, "waiting");
});

test("finish final: flags items the job touched but the report leaves out, once", async () => {
  const job = createJob("coverage test");
  const ctx: any = { jobId: job.id };
  await gateChiller(job.id);
  const report = { stage: "final", summary: "s", findings: [{ item: "SUB-001", statement: "SUB-001 is late", category: "late_submittal", refs: ["submittals.csv#SUB-001"], confidence: 0.9, needs_human: false }], actions_taken: [], open_items: [] };
  const first: any = await TOOLS.finish.run(report, ctx);
  assert.equal(first.status, "incomplete");
  assert.deepEqual(first.missing, ["SUB-003"]);
  const second: any = await TOOLS.finish.run(report, ctx); // a warning, not a wall
  assert.notEqual(second.status, "incomplete");
});

test("journal is hash-chained and detects tampering", async () => {
  const job = createJob("journal test");
  store.log(job.id, "note", { a: 1 });
  assert.equal(store.verifyJournal(job.id).ok, true);
  const { readFileSync, writeFileSync } = await import("node:fs");
  const p = join(store.jobDir(job.id), "journal.jsonl");
  writeFileSync(p, readFileSync(p, "utf8").replace('"a":1', '"a":2'));
  assert.equal(store.verifyJournal(job.id).ok, false);
});
