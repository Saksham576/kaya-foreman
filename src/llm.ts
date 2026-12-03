// Gemini client (REST, no SDK) with function calling, retries, model fallback, token/cost accounting and a cassette
// recorder so a recorded run can be replayed offline, byte for byte, without an API key.
//
// FOREMAN_LLM=live    call the API, record nothing
// FOREMAN_LLM=record  call the API and save every response to cassettes/ (default when GEMINI_API_KEY is set)
// FOREMAN_LLM=replay  never call the API; answer from cassettes/ (default when no key is set)
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./store.ts";

export type Part = { text?: string; functionCall?: { name: string; args: Record<string, unknown>; id?: string }; functionResponse?: { name: string; response: unknown; id?: string }; thoughtSignature?: string; thought?: boolean };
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
};

export const MODELS = (process.env.FOREMAN_MODEL || "gemini-3-flash-preview,gemini-3.5-flash-lite").split(",").map((s) => s.trim()).filter(Boolean);
const KEY = process.env.GEMINI_API_KEY || "";
export const MODE = (process.env.FOREMAN_LLM || (KEY ? "record" : "replay")) as "live" | "record" | "replay";
const CASSETTES = process.env.FOREMAN_CASSETTES || join(ROOT, "cassettes");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Circuit breaker: after 2 failures in a row a model is skipped for 5 minutes (shared by processes via a small file).
const BREAKER = join(CASSETTES, "..", ".foreman-breaker.json");
const tripped = (): Record<string, number> => { try { return JSON.parse(readFileSync(BREAKER, "utf8")); } catch { return {}; } };
const fails: Record<string, number> = {};
function noteFail(model: string) { if (++fails[model] >= 2 || fails[model] === undefined) { const t = tripped(); t[model] = Date.now() + 5 * 60_000; try { writeFileSync(BREAKER, JSON.stringify(t)); } catch { /* best effort */ } } }
const TIMEOUT = Number(process.env.FOREMAN_LLM_TIMEOUT_MS || 30_000);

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
    if (!existsSync(file)) throw new Error(`Replay mode: no recorded answer for this request (${key}). Set GEMINI_API_KEY to run live.`);
    const c = JSON.parse(readFileSync(file, "utf8"));
    return { parts: c.parts, usage: { ...c.usage, ms: 0, cached: true } };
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
