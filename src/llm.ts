// Gemini client (REST, no SDK) with function calling, retries, model fallback, token/cost accounting and a cassette
// recorder so a recorded run can be replayed offline, byte for byte, without an API key.
//
// FOREMAN_LLM=live    call the API, record nothing
// FOREMAN_LLM=record  call the API and save every response to cassettes/ (default when GEMINI_API_KEY is set)
// FOREMAN_LLM=replay  never call the API; answer from cassettes/ (default when no key is set)
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { ROOT } from "./store.ts";

// `claude` holds a Claude reply's content blocks exactly as returned (thinking included), so the next request can send
// them back unchanged; the other parts of that turn are the same reply in the shape the agent loop reads.
export type Part = { text?: string; functionCall?: { name: string; args: Record<string, unknown>; id?: string }; functionResponse?: { name: string; response: unknown; id?: string }; thoughtSignature?: string; thought?: boolean; claude?: unknown[] };
export type Content = { role: "user" | "model"; parts: Part[] };
export type ToolDecl = { name: string; description: string; parameters: Record<string, unknown> };
export type Usage = { input_tokens: number; output_tokens: number; cost_usd: number; ms: number; model: string; cached: boolean; fallback_reason?: string };

// USD per 1M tokens, standard tier. Sources (checked 2026-12-03):
//   https://ai.google.dev/gemini-api/docs/pricing  (3.5 Flash-Lite: $0.30 in / $2.50 out)
//   https://ai.google.dev/gemini-api/docs/generate-content/whats-new-gemini-3.6  (3.6 Flash: $1.50 in / $7.50 out)
// Output includes thinking tokens, which Gemini bills as output.
//   https://ai.google.dev/gemini-api/docs/gemini-3  (3 Flash preview: $0.50 in / $3.00 out)
export const PRICES: Record<string, { in: number; out: number }> = {
  "gemini-3-flash-preview": { in: 0.5, out: 3.0 },
  "gemini-3.6-flash": { in: 1.5, out: 7.5 },
  "gemini-3.5-flash-lite": { in: 0.3, out: 2.5 },
  // https://platform.claude.com/docs/en/about-claude/pricing (cache writes 1.25x input, cache reads 0.1x input)
  "claude-opus-5-5": { in: 4.0, out: 20.0 },
  "claude-sonnet-5-5": { in: 2.0, out: 10.0 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
};

const KEY = process.env.GEMINI_API_KEY || "";
const CLAUDE_KEY = process.env.ANTHROPIC_API_KEY || "";
// Claude is used when FOREMAN_MODEL names a claude-* model, or when only an Anthropic key is set.
export const MODELS = (process.env.FOREMAN_MODEL || (CLAUDE_KEY && !KEY ? "claude-opus-5-5" : "gemini-3-flash-preview,gemini-3.5-flash-lite")).split(",").map((s) => s.trim()).filter(Boolean);
const isClaude = (m: string) => m.startsWith("claude-");
export const MODE = (process.env.FOREMAN_LLM || (KEY || CLAUDE_KEY ? "record" : "replay")) as "live" | "record" | "replay";
// Spend cap across all processes of a run (the demo spawns many): FOREMAN_BUDGET_USD, tracked in a small file.
const BUDGET = Number(process.env.FOREMAN_BUDGET_USD || 0);
const CASSETTES = process.env.FOREMAN_CASSETTES || join(ROOT, "cassettes");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Circuit breaker: after 2 failures in a row a model is skipped for 5 minutes (shared by processes via a small file).
const BREAKER = join(CASSETTES, "..", ".foreman-breaker.json");
const tripped = (): Record<string, number> => { try { return JSON.parse(readFileSync(BREAKER, "utf8")); } catch { return {}; } };
const fails: Record<string, number> = {};
function noteFail(model: string) { if (++fails[model] >= 2 || fails[model] === undefined) { const t = tripped(); t[model] = Date.now() + 5 * 60_000; try { writeFileSync(BREAKER, JSON.stringify(t)); } catch { /* best effort */ } } }
const TIMEOUT = Number(process.env.FOREMAN_LLM_TIMEOUT_MS || 30_000);
const SPEND = join(CASSETTES, "..", ".foreman-spend.json");
const spent = (): number => { try { return JSON.parse(readFileSync(SPEND, "utf8")).usd || 0; } catch { return 0; } };
function addSpend(usd: number) { try { writeFileSync(SPEND, JSON.stringify({ usd: spent() + usd })); } catch { /* best effort */ } }

// Gemini-shaped history -> Claude messages. A model turn that came from Claude is sent back as its original blocks.
function toClaude(contents: Content[]): Anthropic.Beta.BetaMessageParam[] {
  return contents.map((c, i) => {
    if (c.role === "model") {
      const raw = c.parts.find((p) => p.claude)?.claude;
      if (raw) return { role: "assistant", content: raw as Anthropic.Beta.BetaContentBlockParam[] };
      const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
      c.parts.forEach((p, j) => {
        if (p.text && !p.thought) blocks.push({ type: "text", text: p.text });
        if (p.functionCall) blocks.push({ type: "tool_use", id: p.functionCall.id || `call_${i}_${j}`, name: p.functionCall.name, input: p.functionCall.args || {} });
      });
      return { role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "(no reply)" }] };
    }
    const prevCalls = (contents[i - 1]?.parts || []).filter((p) => p.functionCall);
    const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
    c.parts.forEach((p, j) => {
      if (p.functionResponse) {
        const id = p.functionResponse.id || prevCalls[j]?.functionCall?.id || `call_${i - 1}_${j}`;
        blocks.push({ type: "tool_result", tool_use_id: id, content: JSON.stringify(p.functionResponse.response) });
      } else if (p.text) blocks.push({ type: "text", text: p.text });
    });
    return { role: "user", content: blocks };
  });
}

let client: Anthropic | undefined;
async function callClaude(model: string, req: { system: string; contents: Content[]; tools?: ToolDecl[]; json?: boolean }): Promise<{ parts: Part[]; input: number; output: number; cost: number; servedBy: string }> {
  client ??= new Anthropic({ apiKey: CLAUDE_KEY, maxRetries: 4, timeout: 180_000 });
  const res = await client.beta.messages.create({
    model,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    cache_control: { type: "ephemeral" },
    output_config: { effort: "medium" },
    system: req.json ? `${req.system}\n\nAnswer with one JSON value only, no prose and no code fence.` : req.system,
    messages: toClaude(req.contents),
    ...(req.tools?.length ? { tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters as Anthropic.Beta.BetaTool.InputSchema })) } : {}),
  } as Anthropic.Beta.MessageCreateParamsNonStreaming);
  if (res.stop_reason === "refusal") throw new Error(`${model}: refused (${res.stop_details?.category ?? "no category"})`);
  const parts: Part[] = [{ claude: res.content as unknown[] }];
  for (const b of res.content) {
    if (b.type === "text" && b.text) parts.push({ text: b.text });
    else if (b.type === "tool_use") parts.push({ functionCall: { name: b.name, args: (b.input || {}) as Record<string, unknown>, id: b.id } });
  }
  const u = res.usage;
  const servedBy = res.model || model;
  const p = PRICES[servedBy] || PRICES[model] || { in: 0, out: 0 };
  const cw = u.cache_creation_input_tokens || 0, cr = u.cache_read_input_tokens || 0;
  const input = u.input_tokens + cw + cr;
  const cost = (u.input_tokens * p.in + cw * p.in * 1.25 + cr * p.in * 0.1 + u.output_tokens * p.out) / 1e6;
  return { parts, input, output: u.output_tokens, cost, servedBy };
}

export async function generate(req: { system: string; contents: Content[]; tools?: ToolDecl[]; json?: boolean; temperature?: number; label?: string }): Promise<{ parts: Part[]; usage: Usage }> {
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: req.contents,
    generationConfig: { temperature: req.temperature ?? 0.2, ...(req.json ? { responseMimeType: "application/json" } : {}) },
  };
  if (req.tools?.length) {
    body.tools = [{ functionDeclarations: req.tools }];
    body.toolConfig = { functionCallingConfig: { mode: "ANY" } };
  }
  // The cassette key ignores the model, so a replay works whichever model answered when it was recorded.
  const key = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 24);
  const file = join(CASSETTES, `${key}.json`);
  if (MODE === "replay" || (MODE === "record" && existsSync(file) && process.env.FOREMAN_REUSE_CASSETTES === "1")) {
    if (!existsSync(file)) throw new Error(`Replay mode: no recorded answer for this request (${key}). Set GEMINI_API_KEY or ANTHROPIC_API_KEY to run live.`);
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (process.env.FOREMAN_TRACE_CASSETTES) appendFileSync(process.env.FOREMAN_TRACE_CASSETTES, `${key}\n`); // lists the recordings a run uses
    return { parts: c.parts, usage: { ...c.usage, ms: 0, cached: true } };
  }
  if (BUDGET && spent() >= BUDGET) throw new Error(`Budget reached: $${spent().toFixed(2)} of FOREMAN_BUDGET_USD=$${BUDGET} spent. Delete .foreman-spend.json to reset.`);

  if (isClaude(MODELS[0])) {
    if (!CLAUDE_KEY) throw new Error("ANTHROPIC_API_KEY is not set (or use FOREMAN_LLM=replay)");
    let lastErr = "";
    for (const model of MODELS.filter(isClaude)) {
      const t = Date.now();
      try {
        const r = await callClaude(model, req);
        addSpend(r.cost);
        const usage: Usage = { input_tokens: r.input, output_tokens: r.output, cost_usd: r.cost, ms: Date.now() - t, model: r.servedBy, cached: false, ...(r.servedBy !== model ? { fallback_reason: `${model} declined; served by ${r.servedBy}` } : lastErr ? { fallback_reason: lastErr.slice(0, 200) } : {}) };
        if (MODE === "record") { mkdirSync(CASSETTES, { recursive: true }); writeFileSync(file, JSON.stringify({ label: req.label, parts: r.parts, usage }, null, 1)); }
        return { parts: r.parts, usage };
      } catch (e) { lastErr = `${model}: ${(e as Error).message}`; }
    }
    throw new Error(`All models failed: ${lastErr}`);
  }
  if (!KEY) throw new Error("GEMINI_API_KEY is not set (or use FOREMAN_LLM=replay)");

  let lastErr = "";
  for (let attempt = 0; attempt < 6; attempt++) {
    const t0 = tripped();
    const order = MODELS.filter((m, i) => i === MODELS.length - 1 || !(t0[m] > Date.now()));
    for (const model of order) {
      const t = Date.now();
      fails[model] ??= 0;
      let r: Response;
      try {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(model === order[order.length - 1] ? 90_000 : TIMEOUT),
        });
      } catch (e) { lastErr = `${model}: ${(e as Error).message}`; noteFail(model); continue; }
      const j = (await r.json().catch(() => ({}))) as any;
      if (!r.ok) { lastErr = `${model}: HTTP ${r.status} ${j?.error?.message?.slice(0, 160) || ""}`; noteFail(model); continue; }
      fails[model] = 0;
      const parts: Part[] = j.candidates?.[0]?.content?.parts || [];
      if (!parts.length) { lastErr = `${model}: empty answer (${j.candidates?.[0]?.finishReason || "no candidate"})`; continue; }
      const um = j.usageMetadata || {};
      const input = um.promptTokenCount || 0, output = (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0);
      const p = PRICES[model] || { in: 0, out: 0 };
      const usage: Usage = { input_tokens: input, output_tokens: output, cost_usd: (input * p.in + output * p.out) / 1e6, ms: Date.now() - t, model, cached: false, ...(model !== MODELS[0] && lastErr ? { fallback_reason: lastErr.slice(0, 200) } : {}) };
      if (MODE === "record") { mkdirSync(CASSETTES, { recursive: true }); writeFileSync(file, JSON.stringify({ label: req.label, parts, usage }, null, 1)); }
      return { parts, usage };
    }
    await sleep(Math.min(30_000, 2000 * 2 ** attempt));
  }
  throw new Error(`All models failed: ${lastErr}`);
}

/** One JSON answer (no tools). Tolerates a fenced code block around the JSON. */
export async function generateJson<T>(system: string, prompt: string, label: string): Promise<{ value: T; usage: Usage }> {
  const { parts, usage } = await generate({ system, contents: [{ role: "user", parts: [{ text: prompt }] }], json: true, temperature: 0, label });
  const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("").replace(/^```(json)?|```$/gm, "").trim();
  return { value: JSON.parse(text) as T, usage };
}
