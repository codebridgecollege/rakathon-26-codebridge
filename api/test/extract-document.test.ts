// ExtractDocumentWorkflow (src/workflows/extract-document.ts) on a pipeline run's outputs, with the page reader and the
// model mocked: which pages are read by vision and from which image, what the model receives, the fragment it writes
// (docs/research/2026-10-20-case-merge-contract.md), quarantine from the pipeline's identity, a refused part listed as
// unread, the audit rows, and step results without patient text.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { call, mockFetch } from "./helpers";
import { FAKE_NAME, loadFixture } from "./data";
import { modelOn } from "../src/workflows/extract-document";
import { testEnv } from "./helpers";

const DOC = "up-ai-1";
const PREFIX = `org/demo-a/uploads/NO-A/${DOC}/pl-1/`;
const P1 = `${FAKE_NAME}, nar. 1.1.1964, r.č. 645312/1234\nDiagnózy: C20 Zhoubný novotvar konečníku\nCT 17.3.2026: bez známek vzdálených metastáz`;
const P2 = "Vrbenská Lenka, nar. 18.4.1959\nCT břicha 24.9.2026: metastatické postižení jater.";
const VISION_P1 = "[X], nar. [X], r.č. [X]\nDiagnózy: C20 Zhoubný novotvar konečníku\nCT 17.3.2026: bez známek vzdálených metastáz";
const REDACTED = btoa("redacted-page-1");
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const words = (text: string) => text.split(/\s+/).filter(Boolean).map((t, i) => ({ t, c: 90, b: [i * 10, 10, 9, 9] }));
const putJson = (key: string, v: unknown) => env.DOCS.put(key, JSON.stringify(v));

const modelFact = (o: Record<string, unknown>) => ({
  kind: "diagnosis", part: 1, quote: "", subject: "patient", relation: null, status: "documented", negated: false, date_as_written: null, text: "", code: null,
  disease_status: null, primary: null, tnm_as_written: null, stage_kind: null, at_diagnosis: null, site: null, metastasis_status: null, modality: null, region: null,
  specimen: null, tumour_type: null, grade: null, line: null, stop_as_written: null, reason_stopped: null, dose: null, request_kind: null, decision_body: null, scale: null,
  value_as_written: null, reaction: null, risk_type: null, pack_years: null, strength: null, dosing: null, change: null, indication: null, reported_as: "original",
  certainty: "clear", uncertainty: null, ...o,
});
const answer = (content: string, finish = "stop") => Response.json({ choices: [{ message: { content }, finish_reason: finish }] });

beforeEach(async () => {
  await loadFixture();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO documents (org_id, id, case_id, file_name, page_count, original_r2_key, sha256, size_bytes, origin, processing, uploaded_by, state)
       VALUES ('demo-a', ?1, 'NO-A', 'zprava.pdf', 2, ?2, ?3, 10, 'upload', 'processed', 'd2p1', 'processed')`,
    ).bind(DOC, `org/demo-a/uploads/NO-A/${DOC}.pdf`, "c".repeat(64)),
    env.DB.prepare(
      `INSERT INTO pipeline_runs (org_id, id, document_id, case_id, state, pipeline_version, input_sha256, output_prefix, created_by, created_by_name, created_at, updated_at)
       VALUES ('demo-a', 'pl-1', ?1, 'NO-A', 'done', 'dev', ?2, ?3, 'd2p1', 'x', '2026-10-20T08:00:00Z', '2026-10-20T08:00:00Z')`,
    ).bind(DOC, "c".repeat(64), PREFIX),
  ]);
  // The pipeline's outputs: page 1 fair (read by vision), page 2 good with a text layer (not read by vision) and
  // showing another patient; two parts; identity per page.
  await putJson(`${PREFIX}readability.json`, { document: { level: "fair", reasons_cs: [] }, pages: [{ n: 1, level: "fair" }, { n: 2, level: "good" }] });
  for (const [n, text, level] of [[1, P1, "fair"], [2, P2, "good"]] as const) {
    await putJson(`${PREFIX}p${n}.json`, { n, size: [10, 10], text, engine: "tesseract", words: words(text), mean_conf: 90, low_conf_words: 0, verify: [], second_reading: "text_layer", readability: { level, reasons_cs: [], metrics: {} } });
    await putJson(`${PREFIX}p${n}.raw.json`, { n, size: [10, 10], words: words(text), tess_text: text, layer_text: text });
    await env.DOCS.put(`${PREFIX}p${n}.png`, Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0)));
  }
  await putJson(`${PREFIX}parts.json`, { parts: [{ ordinal: 0, pages: [1] }, { ordinal: 1, pages: [2] }] });
  await putJson(`${PREFIX}identity.json`, { result: "conflicts", pages: [{ n: 1, result: "matches" }, { n: 2, result: "conflicts" }] });
});
afterEach(() => vi.restoreAllMocks());

// The page reader and the model. extractPart2 decides what the model answers for part 2.
function mocks(extractPart2: () => Response) {
  const sentToModel: string[] = [];
  const redactAsked: string[] = [];
  const m = mockFetch(async (req) => {
    const u = new URL(req.url);
    if (u.host === "page-reader.test" && u.pathname === "/v1/redact") {
      const b = await req.json<{ pages: { n: number }[]; identity: unknown }>();
      redactAsked.push(JSON.stringify(b.identity));
      return Response.json({ pages: b.pages.map((p) => ({ n: p.n, png_b64: REDACTED, hits: [{ reason: "jméno pacienta", box: [1, 1, 1, 1] }] })) });
    }
    if (u.host === "page-reader.test" && u.pathname === "/v1/compare") {
      const b = await req.json<{ pages: { n: number; text: string }[] }>();
      const at = b.pages[0]!.text.indexOf("C20");
      return Response.json({ pages: [{ n: b.pages[0]!.n, verify: [{ vision: "C20", start: at, end: at + 3, tess: "C2O", conf: 50, box: null, reason: "disagree" }] }] });
    }
    if (u.host === "model.test") {
      const body = await req.text();
      sentToModel.push(body);
      if (body.includes("image_url")) return answer(VISION_P1);
      if (body.includes("Vrbensk") || body.includes("metastatické postižení jater")) return extractPart2();
      return answer(JSON.stringify({ facts: [modelFact({ kind: "diagnosis", quote: "C20 Zhoubný novotvar konečníku", text: "Zhoubný novotvar konečníku", code: "C20", primary: true })] }));
    }
    throw new Error(`unexpected ${u.host}${u.pathname}`);
  });
  return { ...m, sentToModel, redactAsked };
}

async function run() {
  const wf = await introspectWorkflow(env.EXTRACT_DOCUMENT);
  await wf.modifyAll(async (m) => {
    await m.disableRetryDelays();
  });
  await env.EXTRACT_DOCUMENT.create({ id: "ai-pl-1", params: { org: "demo-a", caseId: "NO-A", docId: DOC, runId: "pl-1" } });
  const [inst] = await wf.get();
  return { wf, inst: inst! };
}

const fragment = async () => (await env.DOCS.get(`${PREFIX}fragment-ai.json`))!.json<any>();
// The documents tab's poll (GET /documents/:id/pipeline) as the case's doctor, with the test env's bindings.
const aiOf = async (over: Record<string, unknown> = {}) => {
  const r = await call(`/api/documents/${DOC}/pipeline`, { headers: { "x-demo-user": "d2p1" } }, testEnv(over));
  expect(r.status).toBe(200);
  return ((await r.json()) as any).ai;
};

describe("ExtractDocumentWorkflow", () => {
  it("reads the page that needs it from the redacted image, extracts per part, never sends another patient's page, and writes the fragment", async () => {
    const part2 = JSON.stringify({ facts: [modelFact({ kind: "metastasis", quote: "CT břicha 24.9.2026: metastatické postižení jater.", text: "metastázy jater", site: "játra", metastasis_status: "confirmed", date_as_written: "24.9.2026" })] });
    const m = mocks(() => answer(part2));
    const { wf, inst } = await run();
    await using _ = wf;
    await inst.waitForStatus("complete");

    // Page 1 went to the model as the redacted image only; page 2 (good, with a text layer) was not read by vision.
    const images = m.sentToModel.filter((b) => b.includes("image_url"));
    expect(images).toHaveLength(1);
    expect(images[0]).toContain(`data:image/png;base64,${REDACTED}`);
    expect(images[0]).not.toContain(PNG_B64);
    // The redaction got the case's name forms from the record.
    expect(m.redactAsked[0]).toContain("testova");
    // No identifier of the case, and nothing of the other patient's page 2, reached the model.
    for (const b of m.sentToModel) for (const bad of ["Testová", "645312", "1.1.1964", "Vrbensk", "jater"]) expect(b).not.toContain(bad);

    const vision = await (await env.DOCS.get(`${PREFIX}p1.vision.json`))!.json<{ text: string; verify: number[][]; engine: string }>();
    expect(vision.text).toBe(VISION_P1);
    expect(vision.verify).toEqual([[VISION_P1.indexOf("C20"), VISION_P1.indexOf("C20") + 3]]);

    const f = await fragment();
    // Another patient's page withheld raises no AI alert: the pipeline's identity alert says why.
    expect(f).toMatchObject({ schema: "codebridge.fragment/1", producer: "ai", document_id: DOC, pipeline_run: "pl-1", parts: [`${DOC}/p0`, `${DOC}/p1`], alerts: [] });
    expect(f.outcomes).toEqual([
      { step: "read", part: null, pages: [1], code: null },
      { step: "extract", part: `${DOC}/p0`, pages: [1], code: null },
      { step: "withheld", part: null, pages: [2], code: "identity_conflict" },
    ]);
    expect(await aiOf()).toMatchObject({ state: "done", facts: 1, unread_pages: [2], image_pages: [], codes: ["identity_conflict"], reason: "identity_conflict" });
    expect(f.stages.map((s: { name: string }) => s.name)).toEqual(["read_pages", "extract_facts"]);
    expect(f.facts.map((x: any) => [x.draft_id, x.kind, x.quarantined, x.certainty])).toEqual([
      [`ai:${DOC}:1`, "diagnosis", false, "verify"], // the vision and Tesseract readings disagree on "C20"
    ]);
    expect(f.facts[0].certainty_reason.code).toBe("ocr_check");
    expect(f.sources.map((s: any) => [s.page, s.part, s.quote_text, s.identity])).toEqual([[1, `${DOC}/p0`, "vision", "matches"]]);
    expect(f.sources[0].id).toMatch(/^src-[0-9a-f]{8}$/);
    expect(f.facts.every((x: any) => x.id === undefined && x.key === undefined)).toBe(true);
    const diag = f.checks.find((c: any) => c.looks_for === "diagnosis");
    // Page 2 (another patient) is listed as not read, under its part.
    expect(diag).toMatchObject({ result: "found", covered: [{ document_id: DOC, part: `${DOC}/p0` }], unreadable: [{ document_id: DOC, part: `${DOC}/p1`, page: 2 }] });

    // One access-log row per page and call: page 1 read and extracted; page 2 never sent.
    const log = (await env.DB.prepare("SELECT document_id, page_n, what_cs FROM access_log WHERE action = 'model.call' ORDER BY id").all<any>()).results;
    expect(log.map((l) => [l.document_id, l.page_n])).toEqual([[DOC, 1], [DOC, 1]]);
    expect(log[0].what_cs).toContain("read_page");

    // Step results: IDs, counts and codes only.
    for (const name of ["plan", "read p1", `extract ${DOC}/p0`, "fragment", "case"]) {
      const r = JSON.stringify(await inst.waitForStepResult({ name }));
      for (const bad of [FAKE_NAME, "Vrbensk", "C20", "novotvar", "jater", "1964"]) expect(r).not.toContain(bad);
    }
    expect(await inst.waitForStepResult({ name: "case" })).toEqual({ started: true });
  });

  it("lists a part the content filter refused, or the model answered without facts, in the checks' unreadable pages", async () => {
    // Page 2 is the patient's own here, so it is sent.
    await putJson(`${PREFIX}identity.json`, { result: "matches", pages: [{ n: 1, result: "matches" }, { n: 2, result: "matches" }] });
    mocks(() => answer("", "content_filter"));
    const { wf, inst } = await run();
    await using _ = wf;
    await inst.waitForStatus("complete");
    const f = await fragment();
    expect(f.facts.map((x: any) => x.kind)).toEqual(["diagnosis"]);
    const meta = f.checks.find((c: any) => c.looks_for === "metastasis");
    expect(meta).toMatchObject({ result: "nothing_found", unreadable: [{ document_id: DOC, part: `${DOC}/p1`, page: 2 }] });
    expect(await inst.waitForStepResult({ name: `extract ${DOC}/p1` })).toEqual({ part: 1, code: "refused", facts: 0 });
    // The code outlives the Workflow's output: in the fragment, in its alert, and in the documents tab's poll.
    expect(f.outcomes.find((o: any) => o.part === `${DOC}/p1`)).toEqual({ step: "extract", part: `${DOC}/p1`, pages: [2], code: "refused" });
    expect(f.alerts).toEqual([
      { rule: "ai_not_read", subject: DOC, kind: "unclear", facts: [], message: { id: "alert-ai-not-read", args: { document: DOC, pages: "2", scope: "pages", reason: "refused", code: "refused" } }, note: null },
    ]);
    expect(await aiOf()).toMatchObject({ state: "done", facts: 1, unread_pages: [2], codes: ["refused"], reason: "refused" });
  });

  it("leaves a document the model never read loud: every part's code in the fragment, an alert, and a failed AI state", async () => {
    // The org's budget is used up (as in production, the gate refused every call before anything was sent).
    await env.DB.prepare(
      `INSERT INTO model_calls (id, org_id, case_id, purpose, prompt_ref, prompt_sha256, provider, model, input_sha256, pages, images, input_chars, state, created_at)
       VALUES ('mc-full', 'demo-a', 'NO-A', 'extract_facts', 'x@1', ?1, 'p', 'm', ?1, 600, 0, 0, 'done', ?2)`,
    ).bind("d".repeat(64), new Date().toISOString()).run();
    await putJson(`${PREFIX}identity.json`, { result: "matches", pages: [{ n: 1, result: "matches" }, { n: 2, result: "matches" }] });
    const m = mocks(() => answer(JSON.stringify({ facts: [] })));
    const { wf, inst } = await run();
    await using _ = wf;
    await inst.waitForStatus("complete");
    expect(m.sentToModel).toEqual([]);
    const f = await fragment();
    expect(f.facts).toEqual([]);
    expect(f.outcomes.map((o: any) => [o.step, o.pages, o.code])).toEqual([
      ["read", [1], "budget_org"],
      ["extract", [1], "budget_org"],
      ["extract", [2], "budget_org"],
    ]);
    expect(f.alerts.map((a: any) => [a.rule, a.message.args])).toEqual([["ai_not_read", { document: DOC, pages: "1, 2", scope: "pages", reason: "budget", code: "budget_org" }]]);
    expect(await inst.waitForStepResult({ name: "fragment" })).toMatchObject({ facts: 0, codes: ["budget_org"] });
    const ai = await aiOf();
    expect(ai).toMatchObject({ state: "failed", facts: 0, unread_pages: [1, 2], image_pages: [1], codes: ["budget_org"], reason: "budget", code: "budget_org" });
    expect(Date.parse(ai.finished_at)).toBeGreaterThan(0);
  });

  it("says in the documents tab why no AI ran for a document: off, never started, another patient's, never checked", async () => {
    // No instance and no fragment; the pipeline run ended long ago.
    expect(await aiOf({ MODEL_ORGS: "" })).toMatchObject({ state: "off", codes: [] });
    expect(await aiOf()).toMatchObject({ state: "failed", codes: ["not_started"], reason: "other" });
    await env.DOCS.delete(`${PREFIX}identity.json`);
    expect(await aiOf()).toMatchObject({ state: "failed", codes: ["identity_unchecked"], reason: "identity" });
    await env.DB.prepare("UPDATE documents SET identity = 'conflicts' WHERE id = ?1").bind(DOC).run();
    expect(await aiOf()).toMatchObject({ state: "failed", codes: ["identity_conflict"], reason: "identity_conflict" });
    // A run that just ended waits for its AI part.
    await env.DB.prepare("UPDATE documents SET identity = NULL WHERE id = ?1").bind(DOC).run();
    await putJson(`${PREFIX}identity.json`, { result: "matches", pages: [{ n: 1, result: "matches" }] });
    await env.DB.prepare("UPDATE pipeline_runs SET finished_at = ?1 WHERE id = 'pl-1'").bind(new Date().toISOString()).run();
    expect(await aiOf()).toMatchObject({ state: "queued" });
  });

  it("refuses an answer without its facts list in the extract step", async () => {
    await putJson(`${PREFIX}identity.json`, { result: "matches", pages: [{ n: 1, result: "matches" }, { n: 2, result: "matches" }] });
    mocks(() => answer(JSON.stringify({ items: [] })));
    const { wf, inst } = await run();
    await using _ = wf;
    await inst.waitForStatus("complete");
    expect(await inst.waitForStepResult({ name: `extract ${DOC}/p1` })).toEqual({ part: 1, code: "bad_output", facts: 0 });
    const f = await fragment();
    expect(f.checks[0].unreadable.map((u: any) => u.page)).toEqual([2]);
    expect(f.alerts.map((a: any) => a.message.args)).toEqual([{ document: DOC, pages: "2", scope: "pages", reason: "other", code: "bad_output" }]);
  });

  it("sends nothing without identity.json, nothing of a document marked as another patient's, and no page identity.json does not list", async () => {
    const m = mocks(() => answer(JSON.stringify({ facts: [] })));
    // No identity.json (the identity step failed, or a registered fixture that skips it).
    await env.DOCS.delete(`${PREFIX}identity.json`);
    let { wf, inst } = await run();
    await inst.waitForStatus("complete");
    await wf[Symbol.asyncDispose]();
    expect(m.sentToModel).toEqual([]);
    expect((await fragment()).checks[0].unreadable.map((u: any) => u.page)).toEqual([1, 2]);
    // Pages never checked for identity have no identity alert: the AI's own alert names them.
    expect((await fragment()).alerts.map((a: any) => a.message.args)).toEqual([{ document: DOC, pages: "1, 2", scope: "pages", reason: "identity", code: "identity_unchecked" }]);

    // The registry's verdict on the document, though identity.json says the pages match.
    await putJson(`${PREFIX}identity.json`, { result: "matches", pages: [{ n: 1, result: "matches" }, { n: 2, result: "matches" }] });
    await env.DB.prepare("UPDATE documents SET identity = 'conflicts' WHERE id = ?1").bind(DOC).run();
    await env.DOCS.delete(`${PREFIX}fragment-ai.json`);
    ({ wf, inst } = await (async () => {
      const w = await introspectWorkflow(env.EXTRACT_DOCUMENT);
      await w.modifyAll(async (x) => x.disableRetryDelays());
      await env.EXTRACT_DOCUMENT.create({ id: "ai-pl-1-b", params: { org: "demo-a", caseId: "NO-A", docId: DOC, runId: "pl-1" } });
      return { wf: w, inst: (await w.get())[0]! };
    })());
    await inst.waitForStatus("complete");
    await wf[Symbol.asyncDispose]();
    expect(m.sentToModel).toEqual([]);

    // A page identity.json does not list.
    await env.DB.prepare("UPDATE documents SET identity = NULL WHERE id = ?1").bind(DOC).run();
    await putJson(`${PREFIX}identity.json`, { result: "matches", pages: [{ n: 1, result: "matches" }] });
    ({ wf, inst } = await (async () => {
      const w = await introspectWorkflow(env.EXTRACT_DOCUMENT);
      await w.modifyAll(async (x) => x.disableRetryDelays());
      await env.EXTRACT_DOCUMENT.create({ id: "ai-pl-1-c", params: { org: "demo-a", caseId: "NO-A", docId: DOC, runId: "pl-1" } });
      return { wf: w, inst: (await w.get())[0]! };
    })());
    await using _ = wf;
    await inst.waitForStatus("complete");
    for (const b of m.sentToModel) expect(b).not.toContain("Vrbensk");
    expect(m.sentToModel.length).toBeGreaterThan(0);
  });

  it("stops when a newer pipeline run of the document is done", async () => {
    await env.DB.prepare(
      `INSERT INTO pipeline_runs (org_id, id, document_id, case_id, state, pipeline_version, input_sha256, output_prefix, created_by, created_by_name, created_at, updated_at)
       VALUES ('demo-a', 'pl-2', ?1, 'NO-A', 'done', 'dev', ?2, ?3, 'd2p1', 'x', '2026-10-20T09:00:00Z', '2026-10-20T09:00:00Z')`,
    ).bind(DOC, "c".repeat(64), `org/demo-a/uploads/NO-A/${DOC}/pl-2/`).run();
    const m = mocks(() => answer("{}"));
    const { wf, inst } = await run();
    await using _ = wf;
    await inst.waitForStatus("errored");
    expect(m.sentToModel).toEqual([]);
  });

  it("stops on a document withdrawn meanwhile, and runs only for orgs in MODEL_ORGS", async () => {
    await env.DB.prepare("UPDATE documents SET lifecycle = 'withdrawn', lifecycle_reason_cs = 'x', lifecycle_changed_at = '2026-10-20T09:00:00Z', lifecycle_changed_by = 'd2p1' WHERE id = ?1").bind(DOC).run();
    const m = mocks(() => answer("{}"));
    const { wf, inst } = await run();
    await using _ = wf;
    await inst.waitForStatus("errored");
    expect(m.sentToModel).toEqual([]);
    expect(await env.DOCS.get(`${PREFIX}fragment-ai.json`)).toBeNull();

    expect(modelOn(testEnv({ MODEL_ORGS: "" }), "demo-a")).toBe(false);
    expect(modelOn(testEnv({ MODEL_ORGS: "demo-b" }), "demo-a")).toBe(false);
    expect(modelOn(testEnv({ MODEL_ORGS: "*" }), "demo-a")).toBe(true);
    expect(modelOn(testEnv({ MODEL_ORGS: "*", OPENROUTER_API_KEY: "" }), "demo-a")).toBe(false);
  });
});
