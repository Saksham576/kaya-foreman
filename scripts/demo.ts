// Scripted end-to-end demo of the flagship job over simulated days, with two real process crashes:
//   day 0: the process is killed right after an approved email leaves but before that is recorded -> on restart
//          Foreman finds the email by its idempotency key and does not send it again;
//   day 2: the process is killed in the middle of a work session -> "foreman resume" picks up from the journal.
// Approvals are given by this script and are logged as "PM (demo script)", so nobody mistakes them for a person's.
// Usage: node scripts/demo.ts [--no-crash] [--days 8] [--job "<text>"]
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { HOME, ROOT } from "../src/store.ts";

const args = process.argv.slice(2);
const opt = (n: string, d: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const crash = !args.includes("--no-crash");
const days = Number(opt("--days", "8"));
const job = opt("--job", "Chase every submittal more than a week late, update the log as vendors reply, and tell me which ones put the schedule at risk.");
const APPROVER = "PM (demo script)";

function foreman(cmd: string[], env: Record<string, string> = {}) {
  console.log(`\n\x1b[2m$ foreman ${cmd.map((c) => (c.includes(" ") ? JSON.stringify(c) : c)).join(" ")}${Object.keys(env).length ? `   (${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(" ")})` : ""}\x1b[0m`);
  const r = spawnSync(process.execPath, [join(ROOT, "src", "cli.ts"), ...cmd], { stdio: "inherit", env: { ...process.env, ...env } });
  if (r.status !== 0 && env.FOREMAN_CRASH) console.log("\x1b[31m[process crashed as planned]\x1b[0m");
  return r.status;
}
const pending = () => (JSON.parse(readFileSync(join(HOME, "approvals.json"), "utf8")) as { status: string }[]).filter((a) => a.status === "pending").length;
const jobState = () => existsSync(join(HOME, "jobs", "J-001", "state.json")) ? JSON.parse(readFileSync(join(HOME, "jobs", "J-001", "state.json"), "utf8")) : null;

foreman(["reset"]);
foreman(["job", job]);
for (let d = 0; d < days; d++) {
  if (pending()) {
    if (crash && d === 0) {
      foreman(["approve", "all", "--as", APPROVER, "--no-run"], { FOREMAN_CRASH: "after_send" });
      foreman(["approve", "all", "--as", APPROVER]); // restart: recovers the half-finished send, then continues
    } else foreman(["approve", "all", "--as", APPROVER]);
  }
  const s = jobState();
  if (s?.status === "done" && !pending()) break;
  if (crash && d === 2) {
    if (foreman(["tick", "1"], { FOREMAN_CRASH: "step:2" }) !== 0) foreman(["resume"]); // 99, or an abort code on Windows if the HTTP client was mid-close
  } else foreman(["tick", "1"]);
}
if (pending()) foreman(["approve", "all", "--as", APPROVER]);
foreman(["status"]);
foreman(["report", "J-001"]);
foreman(["verify"]);
