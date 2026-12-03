# Devpost write-up (copy source for the submission form)

**Project name:** Foreman: hand it a site job in plain English, it does the job

**Elevator pitch (tagline, 200 chars):** A general-purpose construction agent that plans, calls specialist agents, waits days for replies, asks before anything leaves the building, survives crashes, and proves every claim.

**Track / division:** Track 01 Amber General Intelligence, Challenge 1.1 Amber Computer · Students

## Inspiration

On a building site, a lot of a project engineer's week is spent on jobs like "chase every submittal that's more than
a week late, update the log as vendors reply, and tell me which ones put the schedule at risk". The job is simple to
say but tiring to do. You open five spreadsheets, write six emails, wait three days, chase the vendor who went
quiet, notice that one reply came from an out-of-office address, update the log, and then work out which delays
actually hit the critical path.

Chatbots can write the emails. They can't carry the job across a week, and you can't trust them with the log or the
outbox. We wanted an agent a project manager could trust like a good junior engineer: it does the whole job, checks
with you before anything irreversible, never makes up a date, and can show where every fact came from.

## What it does

You give Foreman a job in plain English. The same agent and the same tools handle every kind of job.

- **Finds the data and plans.** It lists the project's sources, filters tables (for example "required_by before
  4 Jan and not Approved") and keeps a written plan.
- **Calls specialist agents** when a step needs expertise:
  - **schedule_impact** runs a real critical-path forward and backward pass to find float, milestone slip and risk.
  - **receiving_check** compares a delivery with its purchase order and packing slip, and works out the claim
    deadline.
  - **spec_compliance** compares a submittal with its spec clause by clause. It is model-based, but every quote it
    gives is checked word for word, and a quote that doesn't match downgrades the verdict.
  - Every specialist answer comes back with sources, confidence and a "needs a human" flag.
- **Asks before anything irreversible.** Emails to outside parties and formal status changes go to an approval
  queue. The gate is in code, and there is deliberately no "approve" tool over MCP, so no model or other agent can
  approve on a person's behalf.
- **Works over days.** It ends each session waiting for a reply, a date or a decision. When a reply arrives it
  updates the log, citing that email as the source. It follows up with vendors who stay silent and follows an
  out-of-office reply to the right address.
- **Survives being killed.** Every step goes into a hash-chained journal. Every side effect has an idempotency key.
  After a crash it rebuilds its briefing from disk ("already done", "pending approval", "open threads") and carries
  on without sending anything twice.
- **Never fabricates.** Every finding in the final report must cite a real row, document line, mail or specialist
  answer. A verifier checks every reference, ID and email address before the PM sees the report. A date written
  into the log must appear in a cited source, or the write is refused. A reviewer model checks each session for
  missed rows and unsourced claims.
- **Is callable by other agents** as an MCP server, and reports structured JSON with confidence and cost per run.

## How we built it

- TypeScript on Node 24 (run directly, no build step). The agent and the reviewer run on Claude (Opus 5.5 or
  Haiku 5.5, through the Anthropic SDK) or on Gemini 3 Flash with fallback to 3.5 Flash-Lite and a circuit breaker.
  A spend cap stops model calls at a set dollar amount. Function calling is the only interface between
  the model and the world.
- Every tool has a kind (read, reversible, gated, specialist, control), and the policy for each kind lives in code,
  not in the prompt.
- The project is a simulated world:
  - Tables, documents and a mailbox for a fictitious data-centre fit-out, with a simulated clock.
  - Scripted vendor behaviour: replies after N days, one vendor who only answers a follow-up, an out-of-office
    reply, an SMTP failure.
  - Crash points for testing.
  - All data is fictitious and uses `.example` domains. Provenance is in `docs/DATA.md`.
- Record and replay "cassettes", so anyone can rerun the exact demo offline without an API key.
- An evaluation harness (`npm run eval`) scores six jobs against hand-worked ground truth. They include two jobs the
  agent was never built for, and a prompt-injection attack hidden in a vendor email.

## Challenges we ran into

- **Made-up dates.** Early runs filled forecast dates nobody had given. We fixed this in code, not the prompt: a
  date can't be written to a record, or fed to the schedule specialist, unless a cited source contains it.
- **Finishing too early.** The agent liked to declare victory after sending the first emails. Now a final report is
  refused while a silent vendor hasn't been followed up, and the briefing lists every open thread.
- **Exactly-once email across crashes.** A crash between "sent" and "recorded as sent" is the classic duplicate
  email. The outbox is checked by idempotency key on restart, and the demo kills the process right there on
  purpose.
- **Missing one row out of seven.** Single-pass agents skip rows. The reviewer pass catches these misses, and the
  agent checks each one against the data before fixing it.
- **Preview-model latency.** Calls sometimes took 90 s. We added a 30 s timeout, fallback, and a circuit breaker
  that logs why it fell back.

## Accomplishments that we're proud of

- One unchanged agent runs submittal chasing, delivery claims, spec reviews, RFI reminders and a job it should
  refuse to guess at.
- The flagship job runs over 8 simulated days with two real process crashes, and recovers with zero duplicate
  emails.
- Every number in the report traces to a source, and `foreman verify` proves the journal hasn't been edited.
- The recorded 8-day job cost $0.10 on Claude Haiku 5.5 (79 calls), and every model call is logged with its tokens,
  cost and latency.

## What we learned

The guardrails that matter belong in code: the approval gate, the grounding check and the duplicate check. Prompts
are for judgment. A reviewer pass is cheap and catches the misses that matter. And a long-running agent is mostly
a state-management problem, not a prompting problem.

## What's next for Foreman

- Adapters for real systems behind the same tools: Outlook and Gmail, Procore or ACC submittal logs, and P6 or MS
  Project schedules.
- Batched approval rules, such as auto-approving routine reminders to known vendors, while keeping the gate for
  anything new.
- A requirement-extraction pass before spec review.
- A pilot with a site team.

## Built with

typescript, node.js, claude, anthropic-api, gemini, gemini-api, function-calling, model-context-protocol, mcp, json, critical-path-method

## Links

- Code: https://github.com/Saksham576/kaya-foreman
- Demo video: (add the YouTube/Vimeo link)

---

# Demo video (under 5 minutes): script and shot list

Record the screen at 1080p. Use a terminal on the left and the dashboard (`npm run serve`, http://localhost:4600)
on the right. Use the replay mode so the run is identical every time: `FOREMAN_LLM=replay npm run demo`.

| Time | Shot | Say |
|---|---|---|
| 0:00 to 0:20 | Title card: "Foreman: hand it a site job, it does the job" | "Project engineers spend days on jobs like chasing late submittals. Foreman is a general agent that does the whole job, over days, and asks before anything leaves the building." |
| 0:20 to 0:45 | Terminal: `foreman job "Chase every submittal more than a week late…"` | "This is the challenge's own example. Same agent, same tools, nothing built for this job." |
| 0:45 to 1:25 | Timeline scrolls: list_sources, read_table with the filter, schedule_impact answer | "It finds the log, filters for more than 7 days late (one item is exactly 7 days late and correctly left out), and asks the schedule specialist, which runs a critical-path pass. Every specialist answer carries sources and confidence." |
| 1:25 to 2:00 | Dashboard: approval queue, open one email, click Approve | "Emails to vendors are held for the PM. One vendor owns two items, so it got one combined email. The gate is in code: there's no approve tool for the model or for other agents." |
| 2:00 to 2:30 | Terminal: the simulated crash right after the send, rerun, "recovered: AP-001 already done before crash, not repeated" | "We kill the process between sending and recording. On restart it checks the outbox and doesn't send twice." |
| 2:30 to 3:20 | Ticks through days: replies arrive, out-of-office reply leads to office@, follow-up to the silent vendor, log updates with a mail source | "Days pass. Replies update the log, citing the email. An out-of-office reply points to another address, so it writes there. One vendor stays silent, so it follows up and refuses to call the job done until it has." |
| 3:20 to 3:50 | `foreman report J-001`: table with refs and risk; `foreman verify` | "The final report: each finding has a confidence and sources. The verifier checked every reference, ID and email address. The journal is hash-chained, and verify proves it wasn't edited." |
| 3:50 to 4:30 | `npm run eval` results table | "Six evaluation jobs against hand-worked answers: deliveries, spec compliance, a job it was never built for, a job it must refuse to guess at, and a prompt-injection email." |
| 4:30 to 4:50 | README: models and cost table | "It runs on Claude or Gemini. The recorded 8-day job cost ten US cents on Claude Haiku, every call logged. It runs as an MCP server too." |
| 4:50 to 5:00 | End card: repo link, team names | "Foreman. Thank you." |
