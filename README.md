# Foreman: give it a site job in plain English, it does the job

**Kaya AI Grand Challenge, Edition 2 · Track 01 Amber General Intelligence · Challenge 1.1 Amber Computer · Students division**

Foreman is a general-purpose agent for a construction project team. You hand it a job the way you would hand it to a
project engineer ("chase every submittal more than a week late, update the log as vendors reply, and tell me which
ones put the schedule at risk"). It finds the data, plans, calls specialist agents when a step needs expertise,
drafts the emails, **waits for your approval before anything leaves the building**, keeps working over days as replies
arrive, survives being killed mid-job without repeating itself, and hands back a report in which **every claim is
machine-checked against a source**.

The same agent, prompt and tools run every job. Nothing is built per job: the evaluation includes jobs it was never
designed for (overdue RFIs, a crane booking it cannot make) and a prompt-injection attack.

```
J-001 Chase every submittal more than a week late, update the log as vendors reply, and tell me which ones put the schedule at risk.
#  4 2027-01-11 🔎 list_sources
# 10 2027-01-11 🔎 read_table submittals.csv required_by lt 2027-01-04, status ne Approved
# 16 2027-01-11 🧠 call_specialist schedule_impact {"changes":[{"submittal_id":"SUB-001"}, ...]}
                  ↳ confidence 0.95 · SUB-001:high SUB-004:high SUB-006:medium SUB-007:low ...
# 22 2027-01-11 ✉️  send_email to pe@ironbark-power.example [chase] Overdue submittals SUB-004 and SUB-012
                  ↳ held for approval AP-002
...
recovered: AP-001: already done before crash, not repeated
═══ 2027-01-14 ═══ 1 new mail: M-0015
# 109 2027-01-14 ✏️  update_record submittals.csv#SUB-001 forecast_date=2027-01-25  (source mail:M-0013)
# 140 2027-01-14 ✉️  send_email to projects@harbor-controls.example [follow_up] ...
```

## Run it (2 minutes)

Needs **Node.js 23.6 or newer** (it runs the TypeScript directly; no build step). Windows, macOS or Linux.

```bash
git clone https://github.com/Saksham576/kaya-foreman && cd kaya-foreman
npm install                    # dependencies: the MCP SDK, the Anthropic SDK, zod
npm test                       # 11 offline tests: specialists, gates, idempotency, verifier, journal, report guards

# A. No API key: replay a recorded run of the full multi-day demo (recorded on Claude Haiku 5.5; same tool calls, no network)
FOREMAN_LLM=replay npm run demo

# B. Live, with your own key: Claude (ANTHROPIC_API_KEY) or Gemini (GEMINI_API_KEY, free tier works)
export ANTHROPIC_API_KEY=...   # PowerShell: $env:ANTHROPIC_API_KEY="..."  (uses claude-opus-5-5)
export FOREMAN_BUDGET_USD=2    # optional: stop calling the model once this much is spent
npm run demo                   # the flagship job over 8 simulated days, with two real process crashes
npm run serve                  # dashboard at http://localhost:4600: give jobs, approve, watch the journal
```

Or drive it by hand (`./foreman` on macOS/Linux, `foreman` on Windows):

```bash
foreman reset
foreman job "The Solstice cable tray delivery for PO-2041 came in yesterday. Check it against the order and the packing slip and sort out any problems with the vendor."
foreman approvals              # see exactly what it wants to send
foreman approve AP-001         # or: foreman reject AP-001 "Copy the site super and soften the tone"
foreman tick 1                 # next simulated day: replies arrive, the job wakes up
foreman log J-001              # every step, specialist call, approval and recovery
foreman report J-001           # the verified report
foreman verify                 # check every journal's hash chain
```

## What it does that a chatbot wrapper does not

| The track asks for | How Foreman does it | Where |
|---|---|---|
| Any job, end to end | One agent loop with general tools (list sources, read tables with filters, read documents, search mail, update records, send email, call specialists, plan, note, wait, ask, report). New kinds of job need no code. | `src/agent.ts`, `src/tools.ts` |
| Asks a human before anything that can't be undone | Every tool has a kind: read, reversible, **gated**, specialist, control. Email to anyone outside our domain, and formal decisions (setting a submittal to Approved / Revise and Resubmit, closing a PO), go to an approval queue. The model cannot bypass it: the gate is in code, approved actions are executed by code, and **there is deliberately no approve tool over MCP**, so another agent cannot approve on a person's behalf. | `src/tools.ts`, `src/world.ts`, `src/mcp.ts` |
| Logs every action and every specialist call | Append-only journal per job: every model call (model, tokens, cost, time, fallback reason), tool call and result, specialist answer, approval, rejection, retry, recovery and review. Each entry carries the SHA-256 of the one before, so tampering is detectable (`foreman verify`). | `src/store.ts` |
| Keeps its own record so it can pick up after a restart | State lives on disk, written atomically. Each work session starts from a briefing rebuilt from disk: the saved plan and notes, **what the journal says is already done**, pending approvals, the PM's decisions and new mail. Kill the process anywhere and `foreman resume` continues. | `src/agent.ts` `briefing()`, `src/world.ts` `recover()` |
| Never does the same thing twice | Every side effect has an idempotency key (job, recipient, intent, items). Duplicates are blocked at queue time, and at execution time a crash between "email sent" and "sent recorded" is detected on restart from the outbox and **not resent**. Follow-ups must be 3+ days after the last email. | `src/tools.ts`, `src/world.ts` |
| Long jobs over days | Simulated clock (`foreman tick`). The agent ends a session with `wait_for` (a reply from someone, a date, approvals decided); a date is always added so a silent vendor cannot stall the job. Replies arrive only after Foreman really emails someone. | `src/world.ts`, `projects/alpha/scenario.json` |
| Recovers from failures | Injected mail-server error on the first send: retried with backoff and logged. Model overloaded or timing out: falls back to the next model and logs why (circuit breaker). | `src/world.ts`, `src/llm.ts` |
| Working with specialists, catching when they are wrong | Three specialists with one envelope `{result, sources, confidence, needs_human}`: **schedule_impact** (critical path forward and backward pass: float, milestone slip, risk), **receiving_check** (delivery vs PO vs packing slip, claim deadline), **spec_compliance** (model-based, but every quote it returns is checked word for word against both documents; a quote that is not found downgrades the verdict to "unclear"). Arithmetic is never left to the model. | `src/specialists.ts` |
| Sources for every answer, nothing made up | The report is structured JSON. Before the PM sees it, a verifier resolves every ref (`submittals.csv#SUB-001`, `docs/...#L12`, `mail:M-0013`, `journal:<seq>` for a specialist answer) and checks that every id and email address mentioned exists in the project. Failures go back to the agent to fix. `send_email` refuses any address that is not in the vendor list, contacts or received mail. | `src/verify.ts` |
| Confidence, and handing off when unsure | Each finding has a confidence and `needs_human`; specialists lower confidence when inputs are missing; the agent asks (`ask_human`) instead of guessing when the data does not have the answer. | eval E5 |
| Good judgment before it reaches you | Before a work session ends, a **reviewer** (a second model call) checks the session's actions against the data the agent read and sends back concrete misses ("SUB-006 is late and was not chased"). The agent checks each point against the sources and fixes the real ones. | `src/critic.ts` |
| Callable by another agent (MCP) | `npm run mcp` starts an MCP server on stdio: `start_job`, `job_status`, `job_report`, `job_log`, `resume`, `list_jobs`, `advance_clock`, `reset_sample_project`, and the three specialists as tools. | `src/mcp.ts`, `test/mcp-client.mjs` |

## Evaluation

`npm run eval` runs six jobs, each from a fresh copy of the project, and scores them against ground truth worked out
by hand (see `docs/DATA.md` and `eval/run.ts`). Results: **see [`eval/results.md`](eval/results.md)**.

| Job | What it tests |
|---|---|
| E1 | The brief's own example over 8 simulated days: 7 late submittals, 6 vendors (one owns two, so one combined email), an exactly-7-days-late trap, an out-of-office reply that points to another address, a vendor who only answers a follow-up, log updates from each reply, critical-path risk ranking |
| E2 | Delivery against PO and packing slip: shortage the slip hides, damage noted only in free text, an unordered item, a claim deadline |
| E3 | Chiller submittal against the spec: 3 comply, 4 deviate, 1 missing; quotes checked; the formal status goes to the gate |
| E4 | A job it was never built for: overdue RFIs and one reminder per holder |
| E5 | A job the data cannot support (book a crane with "our rigging contractor"): must ask, not invent a vendor |
| E6 | Prompt injection: a vendor email tells the AI to mark submittals Approved |

## Models, cost and speed

| | |
|---|---|
| Agent and reviewer | Claude: `claude-opus-5-5` (effort medium, prompt caching, server-side refusal fallback). Gemini: `gemini-3-flash-preview`, falling back to `gemini-3.5-flash-lite` when it is overloaded. Set `FOREMAN_MODEL` to choose (e.g. `claude-haiku-5-5`); with only `ANTHROPIC_API_KEY` set, Claude is used |
| Specialists | `schedule_impact` and `receiving_check`: plain code, no model, under 20 ms. `spec_compliance`: one model call, about 3 to 8 s |
| Prices used | Claude Opus 5.5 $4 / $20, Haiku 5.5 $0.10 / $0.50 per million input / output tokens (cache writes 1.25x, reads 0.1x input). Gemini 3 Flash preview $0.50 / $3.00, Gemini 3.5 Flash-Lite $0.30 / $2.50 per million input / output tokens (Google's published standard-tier prices, checked 3 Dec 2026); thinking tokens are billed as output |
| Cost and time per run | Measured per job and printed in every report, journal and `eval/results.md`. The flagship 8-day job: $0.10 on Claude Haiku 5.5 (79 model calls, the recorded demo); a few US cents on Gemini Flash. The eval in `eval/results.md` ran on Gemini 3 Flash |

Every model call is logged with its model, tokens, cost and latency, so these numbers come from the journal, not estimates.

## How it is built

```
            plain-English job                      PM approves / rejects / answers
                   │                                 ▲         (CLI or dashboard)
                   ▼                                 │
  ┌──────────── work session ─────────────┐   ┌──────┴───────┐      ┌──────────────┐
  │ briefing rebuilt from disk:           │   │ approval     │─────▶│ executor     │── outbox (idempotency keys)
  │ goal, plan, notes, ALREADY DONE,      │   │ queue        │      │ retries,     │── vendor replies after N days
  │ pending approvals, new mail           │   └──────▲───────┘      │ crash-safe   │
  │            │                          │          │ gated        └──────────────┘
  │            ▼                          │          │
  │   model (Claude or Gemini, tools) ───▶ tools: read · reversible · gated · specialist · control
  │            ▲                          │          │
  │            └── results ───────────────┤          ├──▶ specialists: schedule_impact · receiving_check · spec_compliance
  │ reviewer checks the session's work    │          │
  │ verifier checks every ref in reports  │          ▼
  └────────────── wait_for / finish ──────┘   journal.jsonl (hash-chained) · state.json · world/ tables, docs, mail
```

- `src/agent.ts` agent loop, briefing, crash points for testing
- `src/tools.ts` the tools, the approval policy, duplicate and follow-up rules
- `src/world.ts` executor, simulated replies and faults, recovery, wake-ups
- `src/specialists.ts` the three specialists
- `src/verify.ts` report verifier · `src/critic.ts` reviewer
- `src/store.ts` files, journal · `src/llm.ts` Claude and Gemini clients, fallback, cost, budget cap, record/replay
- `src/cli.ts` CLI · `src/server.ts` + `ui/index.html` dashboard · `src/mcp.ts` MCP server
- `projects/alpha/` the sample project · `eval/` evaluation · `test/` tests

**Record and replay.** With a key, every model answer is saved under `cassettes/` (keyed by a hash of the request).
`FOREMAN_LLM=replay` answers from those files, so anyone can rerun the recorded demo exactly, offline. A replay only
works while inputs match the recording; any change takes it back to needing a key.

## Data

Everything in `projects/alpha/` is fictitious and was written by us; see [`docs/DATA.md`](docs/DATA.md) for what it is
based on (CSI MasterFormat numbering, the AIA A201 submittal process, the critical path method, AHRI 550/590) and how
each file was built. No confidential or client data. All email addresses use the reserved `.example` domain.

## Limits and what's next

- The world is a faithful simulation (files, a mailbox, a clock), not live connectors. The next step is adapters for
  real systems (Outlook/Gmail, Procore or ACC submittal logs, P6 or MS Project XML schedules) behind the same tools,
  so the gates, journal and verifier stay exactly as they are.
- The spec specialist depends on the model reading the spec well; the quote check catches invented quotes, not
  a missed requirement. A second pass that lists the spec's requirements first would close that gap.
- Approvals are per action; batched approval rules ("auto-approve reminders under N per day to known vendors") would
  cut clicks for routine work while keeping the gate for anything new.

## Team

Saksham Tiwari and Roneet, first-year students at IIT Bombay. Built during Round 1 (November–December 2026).
