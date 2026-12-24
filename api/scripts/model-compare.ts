// Fact extraction of stored synthetic documents with another model, exactly as the Worker would run it, to compare
// models (docs/research/2026-12-21-model-comparison-plan.md).
//
//   cd api && npx tsx scripts/model-compare.ts --label opus --model anthropic/claude-opus-5.6 \
//       --route google-vertex/europe --effort medium [--no-zdr] [--case NO-020] [--run 2] [--timeout-ms 240000] [--per-page]
//   cd api && npx tsx scripts/model-compare.ts --label luna --baseline
//
// Input: api/.cache/compare/<case>/<document>/, the production pipeline's stored outputs of one document (page records,
// raw pages, vision readings, parts.json, identity.json, ai-part-<n>.json) and <case>/case-identity.json, downloaded
// from R2 for synthetic cases only. Unlike scripts/extract-eval.ts it repeats none of the page reading: every model
// reads the same text the Worker's model read. Per part it builds the request the Worker's extract step builds
// (readingFor, buildPayload, pseudonymization) with the model and endpoint swapped, then drafts the document with the
// Worker's fragment-step checks (draftDocument). --baseline sends nothing and drafts the stored answers of the
// configured model instead, so the baseline goes through the same code.
//
// Output: api/.cache/compare-out/<label>/<case>/<document>.json (gitignored: it holds verbatim quotes). Answers are
// cached in api/.cache/compare-answers/ by payload and --run, so a rerun costs nothing and --run 2 is a second sample.
// The key is read from api/.dev.vars and never printed.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { IdentityResult } from "@codebridge/domain/extraction/types";
import { aiFragmentIds, draftDocument, sha256Hex, type CallAnswer, type PageReading } from "../src/domain/extract/build";
import { readingFor } from "../src/domain/extract/plan";
import type { ModelAnswer } from "../src/domain/extract/schema";
import type { CaseIdentity } from "../src/domain/pseudonymize";
import { loadPrompt } from "../src/prompts";
import { buildPayload, pseudonymizeParts } from "../src/services/model-payload";
import { pinnedRoute } from "../src/services/openrouter-route";
import { fetchWithRetry } from "../src/services/retry";

const API = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IN = join(API, ".cache/compare");
// As the Worker's extract step (workflows/extract-document.ts EXTRACT_TOKENS).
const EXTRACT_TOKENS = 24000;

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

function wranglerVar(name: string): string {
  const m = new RegExp(`"${name}":\\s*"([^"]*)"`).exec(readFileSync(join(API, "wrangler.jsonc"), "utf8"));
  if (!m) throw new Error(`${name} missing in wrangler.jsonc`);
  return m[1]!;
}

const json = <T>(f: string): T | null => (existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as T) : null);

type Rec = { text: string; words: PageReading["words"]; verify: { start: number | null; end: number | null }[]; readability: { level: "good" | "fair" | "poor" | "empty" } };

// The document's parts as the Worker reads parts.json (workflows/extract-document.ts partsOf).
function partsOf(dir: string, docId: string, n: number) {
  const split = json<{ parts: { ordinal: number; pages: number[] }[] }>(join(dir, "parts.json"));
  const seen = new Set<number>();
  const parts = (split?.parts ?? [])
    .filter((x) => Number.isInteger(x.ordinal) && !seen.has(x.ordinal) && (seen.add(x.ordinal), true))
    .map((x) => ({ ordinal: x.ordinal, pages: [...new Set((x.pages ?? []).filter((k) => Number.isInteger(k) && k >= 1 && k <= n))].sort((a, b) => a - b) }))
    .filter((x) => x.pages.length);
  if (!parts.length) return [{ id: `${docId}/p0`, ordinal: 0, pages: Array.from({ length: n }, (_, i) => i + 1) }];
  return parts.map((x) => ({ id: `${docId}/p${x.ordinal}`, ordinal: x.ordinal, pages: x.pages }));
}

async function main() {
  const label = flag("--label");
  if (!label) throw new Error("--label names the output folder");
  const baseline = args.includes("--baseline");
  const model = baseline ? wranglerVar("MODEL_NAME") : flag("--model");
  const route = flag("--route");
  if (!baseline && (!model || !route)) throw new Error("--model and --route are required, or --baseline");
  const effort = flag("--effort") ?? wranglerVar("MODEL_REASONING_EFFORT");
  const runNo = flag("--run") ?? "1";
  const only = args.flatMap((a, i) => (args[i - 1] === "--case" ? [a] : []));
  // The Worker's pin refuses providers that keep the data. --no-zdr drops only that, for a model with no such EU
  // endpoint, on synthetic documents (Juro's OK of 2026-12-24 for Opus 5.6); training on the data stays refused.
  const routing = route ? (args.includes("--no-zdr") ? { ...pinnedRoute(route), zdr: false } : pinnedRoute(route)) : null;
  const key = /^OPENROUTER_API_KEY=(.*)$/m.exec(readFileSync(join(API, ".dev.vars"), "utf8"))?.[1]?.trim().replace(/^"|"$/g, "");
  const base = wranglerVar("MODEL_BASE");
  // The Worker's limits, so an answer too slow for production fails here too.
  // --timeout-ms measures a slower model under a longer limit; the deadline stays 30 s above it, as in wrangler.jsonc.
  const timeoutMs = Number(flag("--timeout-ms") ?? wranglerVar("MODEL_TIMEOUT_MS"));
  const deadlineMs = flag("--timeout-ms") ? timeoutMs + 30000 : Number(wranglerVar("MODEL_DEADLINE_MS"));
  const limits = { attempts: Number(wranglerVar("LLM_MAX_ATTEMPTS")), baseMs: Number(wranglerVar("LLM_RETRY_BASE_MS")), maxDelayMs: Number(wranglerVar("MODEL_MAX_RETRY_WAIT_MS")), timeoutMs, deadlineMs };
  const maxInputChars = Number(wranglerVar("MODEL_MAX_INPUT_CHARS"));
  const prompt = await loadPrompt("extract-facts-cs");
  const answers = join(API, ".cache/compare-answers");
  mkdirSync(answers, { recursive: true });
  let total = 0;

  for (const caseId of readdirSync(IN).filter((c) => !only.length || only.includes(c)).sort()) {
    const identity = json<CaseIdentity>(join(IN, caseId, "case-identity.json"))!;
    const identitySha = await sha256Hex(JSON.stringify(identity));
    for (const docId of readdirSync(join(IN, caseId)).filter((d) => existsSync(join(IN, caseId, d, "meta.json"))).sort()) {
      const dir = join(IN, caseId, docId);
      const n = json<{ pages: number }>(join(dir, "meta.json"))!.pages;
      // Withheld pages as the Worker's plan step: without identity.json all, else those not listed or conflicting.
      const ident = json<{ pages?: { n: number; result: IdentityResult }[] }>(join(dir, "identity.json"));
      const checked = new Map((ident?.pages ?? []).map((x) => [x.n, x.result]));
      const all = Array.from({ length: n }, (_, i) => i + 1);
      const foreign = !ident ? all : all.filter((k) => !checked.has(k) || checked.get(k) === "conflicts");
      const pages: PageReading[] = all.map((k) => {
        const rec = json<Rec>(join(dir, `p${k}.json`))!;
        const raw = json<{ layer_text?: string }>(join(dir, `p${k}.raw.json`))!;
        const vision = json<{ text: string; verify: [number, number][]; engine: string }>(join(dir, `p${k}.vision.json`));
        const r = readingFor({ vision, layerText: raw.layer_text ?? "", tessText: rec.text, tessVerify: rec.verify, tessEngine: "tesseract" });
        return { page: k, text: r.text, quoteText: r.quoteText, engine: r.engine, words: rec.words, readability: rec.readability.level, verify: r.verify, identity: checked.get(k) ?? "cannot_verify" };
      });
      const byPart = partsOf(dir, docId, n).map((p) => ({ ...p, pages: p.pages.filter((k) => !foreign.includes(k)) })).filter((p) => p.pages.length);
      // --per-page sends each page of a part in its own call (one answer per page stays under the output cap); the
      // facts keep their part. The Worker sends one call per part.
      const parts = args.includes("--per-page") ? byPart.flatMap((p) => p.pages.map((k) => ({ ...p, pages: [k] }))) : byPart;
      const calls: CallAnswer[] = [];
      const unreadPages = foreign.map((k) => k - 1);
      const timing: { part: string; seconds: number | null; cost: number | null; outcome: string; tokens?: { out: number | null; reasoning: number | null } | null }[] = [];
      for (const part of parts) {
        const idx = part.pages.map((k) => k - 1);
        const texts = idx.map((i) => pages[i]!.text);
        let output: string | null = null;
        if (baseline) {
          const stored = json<{ output: string; identity_sha256?: string }>(join(dir, `ai-part-${part.ordinal}.json`));
          output = stored && stored.identity_sha256 === identitySha ? stored.output : null;
          timing.push({ part: part.id, seconds: null, cost: null, outcome: output ? "stored" : "no_stored_answer" });
        } else {
          const { body } = buildPayload({ prompt, text: idx.map((i) => ({ ref: { docId, page: i + 1 }, text: pages[i]!.text })), imagesBase64: [], identity, model: model!, routing, maxOutputTokens: EXTRACT_TOKENS, reasoningEffort: effort || null, maxInputChars, purpose: "extract_facts" });
          const payload = JSON.stringify(body);
          const cacheFile = join(answers, `${await sha256Hex(payload)}-run${runNo}.json`);
          const hit = json<{ output: string; seconds: number; cost: number | null }>(cacheFile);
          if (hit) {
            output = hit.output;
            timing.push({ part: part.id, seconds: hit.seconds, cost: hit.cost, outcome: "cached" });
          } else {
            const t0 = Date.now();
            let outcome = "ok";
            let cost: number | null = null;
            let tokens: { out: number | null; reasoning: number | null } | null = null;
            try {
              const { res } = await fetchWithRetry(`${base.replace(/\/+$/, "")}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: payload }, limits);
              const d = (await res.json().catch(() => null)) as { choices?: { message?: { content?: string | null }; finish_reason?: string }[]; usage?: { cost?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } }; error?: { code?: number } } | null;
              const choice = d?.choices?.[0];
              cost = d?.usage?.cost ?? null;
              tokens = { out: d?.usage?.completion_tokens ?? null, reasoning: d?.usage?.completion_tokens_details?.reasoning_tokens ?? null };
              // A cut-off answer is kept beside the cache (gitignored), to see why it ran long; it is never used.
              if (choice?.finish_reason === "length") writeFileSync(cacheFile.replace(/\.json$/, ".cut.json"), JSON.stringify({ content: choice.message?.content ?? null, usage: d?.usage ?? null }));
              if (!res.ok) outcome = `http_${res.status}`;
              else if (choice?.finish_reason !== "stop" || !choice.message?.content) outcome = `finish_${choice?.finish_reason ?? "none"}`;
              else output = choice.message.content;
            } catch {
              // The message only: it may name the request, never the key.
              outcome = "timeout_or_network";
            }
            const seconds = (Date.now() - t0) / 1000;
            total += cost ?? 0;
            if (output) writeFileSync(cacheFile, JSON.stringify({ output, seconds, cost, tokens, model, route }));
            timing.push({ part: part.id, seconds, cost, outcome, tokens });
          }
        }
        let answer: ModelAnswer | null = null;
        try {
          answer = output ? (JSON.parse(output) as ModelAnswer) : null;
        } catch {
          answer = null;
        }
        if (!answer || !Array.isArray(answer.facts)) {
          unreadPages.push(...idx);
          continue;
        }
        calls.push({ pages: idx, part: part.id, parts: pseudonymizeParts(texts, identity), answer });
      }
      const allParts = partsOf(dir, docId, n);
      const partOf = (i: number) => allParts.find((x) => x.pages.includes(i + 1))?.id ?? null;
      const d = await draftDocument({ doc: { documentId: docId, part: null, pages }, calls, unreadPages, ids: aiFragmentIds(docId), partOf });
      const fromModel = calls.reduce((s, c) => s + c.answer.facts.length, 0);
      const out = join(API, ".cache/compare-out", `${label}${runNo === "1" ? "" : `-run${runNo}`}`, caseId);
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, `${docId}.json`), JSON.stringify({ model, route, effort, run: runNo, timing, from_model: fromModel, report: d.report, facts: d.facts, sources: d.sources }, null, 1));
      const secs = timing.map((t) => t.seconds ?? 0);
      console.log(`${caseId} ${docId}: ${fromModel} from the model in ${calls.length}/${parts.length} part(s), kept ${d.report.kept} (verify ${d.report.verify}, quarantined ${d.report.quarantined}), dropped ${JSON.stringify(d.report.dropped)}; ${timing.map((t) => t.outcome).join(",")}; max ${Math.max(0, ...secs).toFixed(0)} s`);
    }
  }
  if (!baseline) console.log(`spent $${total.toFixed(3)} on new calls`);
}

main().catch((e) => {
  console.error(`model-compare failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
