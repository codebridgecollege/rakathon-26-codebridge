// The document pipeline without an LLM (step 6, slice b-1): start a run on a stored document, read its result, and warm
// the page reader service before a demo. The run itself is ProcessDocumentWorkflow (workflows/process-document.ts).
import { Hono } from "hono";
import type { AppEnv } from "../types";
import { ApiError, E } from "../http/errors";
import { assertCan } from "@codebridge/domain/roles";
import { POOR_COPY_CS, READABILITY_CS } from "../domain/pipeline";
import { audit } from "../middleware/audit";
import { documentRow, uploadContext } from "../store/documents";
import { UP } from "../domain/documents";
import { assertUnlocked } from "./documents";
import { POOL_SIZE, pageReader, pipelineOn } from "../services/page-reader";
import { openCase } from "./access-check";
import { actorOf, answer, caseFor, label, orgQuery, tx } from "./write-context";
import { pipelineOff as off, startRun } from "./pipeline-start";
import { caseRefusal } from "../store/case-merge";
import { modelOn } from "../workflows/extract-document";
import { aiReason, type Fragment } from "@codebridge/domain/fragments";
import type { AiStatus } from "@codebridge/domain/wire";
// How long the warm route waits for one page reader instance; under the page's 20 s request timeout.
const WARM_WAIT_MS = 12_000;
const STAGE_CS: Record<string, string> = { inspect: "kontrola souboru", pages: "čtení stránek", analyze: "kontrola čitelnosti", labs: "laboratorní hodnoty", write: "zápis výsledku" };

type RunRow = {
  id: string; document_id: string; case_id: string; state: string; stage: string | null; error_code: string | null; pipeline_version: string;
  container_versions_json: string | null; stages_json: string | null; output_prefix: string; page_count: number | null; readability: string | null;
  readability_reasons_json: string | null; verify_count: number | null; lab_points: number | null; lab_unclear: number | null; diff_same: number | null;
  diff_verify: number | null; diff_silent: number | null; diff_missing: number | null; created_by_name: string; created_at: string; finished_at: string | null;
};

// How long after its pipeline run ended a document without an AI instance counts as waiting for it: ProcessDocument
// marks the run done in its "write" step and starts the AI a few steps later.
const AI_START_GRACE_MS = 120_000;

/**
 * The AI part of a document's latest pipeline run (wire.ts AiStatus): from fragment-ai.json once written (it keeps the
 * steps' codes), else from the Workflow instance `ai-<run>`, else from why ProcessDocument would not start one. Codes,
 * counts and page numbers only.
 */
export async function aiStatus(env: Env, org: string, r: { id: string; state: string; output_prefix: string; finished_at: string | null }, docIdentity: string | null): Promise<AiStatus> {
  const none = { facts: null, unread_pages: [], image_pages: [], codes: [], reason: null, code: null, finished_at: null };
  const failed = (code: string): AiStatus => ({ ...none, state: "failed", codes: [code], reason: aiReason(code), code });
  const obj = r.state === "done" ? await env.DOCS.get(`${r.output_prefix}fragment-ai.json`) : null;
  if (obj) {
    const f = await obj.json<Fragment>();
    const outcomes = f.outcomes ?? [];
    const codes = [...new Set(outcomes.flatMap((o) => (o.code ? [o.code] : [])))];
    // Pages never read by the model; a failed vision reading of a page still extracted from its local text is not one.
    const unread = [...new Set(outcomes.filter((o) => o.code && o.step !== "read").flatMap((o) => o.pages))].sort((a, b) => a - b);
    const image = [...new Set(outcomes.filter((o) => o.code && o.step === "read").flatMap((o) => o.pages))].sort((a, b) => a - b);
    const read = outcomes.some((o) => o.step === "extract" && !o.code);
    // The reason of the alert the fragment carries, so the page and the alert list say the same; another patient's
    // pages (no alert of the AI's own) only when nothing else failed.
    const alert = f.alerts.find((a) => a.rule === "ai_not_read");
    const code = alert ? String(alert.message.args.code ?? "") || null : (codes[0] ?? null);
    const reason = alert ? String(alert.message.args.reason ?? "other") : code ? aiReason(code) : null;
    return {
      // A fragment from before outcomes were recorded counts as done: it was written, its codes are gone.
      state: read || !f.outcomes ? "done" : "failed",
      facts: f.facts.filter((x) => !x.quarantined).length,
      unread_pages: unread,
      image_pages: image,
      codes,
      reason,
      code,
      finished_at: obj.uploaded.toISOString(),
    };
  }
  const wf = (env as unknown as { EXTRACT_DOCUMENT?: Workflow }).EXTRACT_DOCUMENT;
  let status: InstanceStatus | null = null;
  try {
    status = wf ? await (await wf.get(`ai-${r.id}`)).status() : null;
  } catch {
    // No such instance: never started (yet), or the engine no longer keeps it.
    status = null;
  }
  if (status) {
    // "waiting": a step pausing before its retry, still reading.
    if (status.status === "running" || status.status === "waiting" || status.status === "waitingForPause") return { ...none, state: "running" };
    // Complete means the fragment was written; if it is not there (deleted since), say so instead of polling on.
    if (status.status === "complete") return (await env.DOCS.head(`${r.output_prefix}fragment-ai.json`)) ? { ...none, state: "running" } : failed("fragment_missing");
    if (status.status === "errored" || status.status === "terminated") {
      // The engine reports "NonRetryableError: <code>"; only a fixed code is kept, never other text.
      const m = /(?:^|: )([a-z_]{1,40})$/.exec(status.error?.message ?? "");
      return failed(m?.[1] ?? "workflow_failed");
    }
    return { ...none, state: "queued" };
  }
  if (!modelOn(env, org)) return { ...none, state: "off" };
  // The AI follows a pipeline run still going.
  if (r.state !== "done") return { ...none, state: "queued" };
  // ProcessDocument starts no AI for a document of another patient, nor for one whose pages were never checked.
  if (docIdentity === "conflicts") return failed("identity_conflict");
  if (!(await env.DOCS.head(`${r.output_prefix}identity.json`))) return failed("identity_unchecked");
  if (r.finished_at && Date.now() - Date.parse(r.finished_at) < AI_START_GRACE_MS) return { ...none, state: "queued" };
  return failed("not_started");
}

// How long after a reading ends its case merge may still be going before the document says it failed.
const MERGE_LOST_MS = 20 * 60_000;

export const pipeline = new Hono<AppEnv>()
  .post("/documents/:id/process", async (c) => {
    const docId = c.req.param("id");
    const d = await documentRow(c.env.DB, c.var.viewer.org, docId);
    label(c, "zpracování dokumentu", d?.case_id ?? null);
    if (!d) throw E.pageNotFound();
    const { breakGlass } = await caseFor(c, d.case_id, "document.process");
    // A closed case or an approved conclusion: the record must not change under it, as for uploads.
    const u = await uploadContext(c.env.DB, c.var.viewer.org, d.case_id);
    if (!u) throw E.caseNotFound();
    assertUnlocked(u);
    if (!pipelineOn(c.env, c.var.viewer.org)) throw off();
    if (!d.original_r2_key || !d.sha256) throw new ApiError(409, "no_file", "Dokument nemá uložený soubor ke zpracování.");
    if (d.unread_reason) throw UP.notReadable();
    const runId = await startRun(c, { id: docId, case_id: d.case_id, sha256: d.sha256 }, breakGlass, false);
    return answer(c, { run_id: runId, state: "queued" }, {}, 201);
  })
  .get("/documents/:id/pipeline", async (c) => {
    const docId = c.req.param("id");
    const d = await documentRow(c.env.DB, c.var.viewer.org, docId);
    if (!d) throw E.pageNotFound();
    await openCase(c, d.case_id, "clinical");
    await audit(c, { action: "pipeline.view", case_id: d.case_id, document_id: docId, what_cs: "zobrazil(a) výsledek zpracování dokumentu bez AI" });
    const r = await orgQuery(c, "SELECT * FROM pipeline_runs WHERE org_id = ?org AND document_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 1", docId).first<RunRow>();
    // unread_reason: the pipeline does not read this document (migration 0024), so the page offers no reading of it.
    const unread_reason = d.unread_reason;
    if (!r) return c.json({ document_id: docId, run: null, enabled: pipelineOn(c.env, c.var.viewer.org), unread_reason });
    const out = r.state === "done";
    // A case whose current run is prepared data (a fixture) is left alone by the case merge (store/case-merge.ts), so a
    // document read since never reaches the case. Said on the document, so a reading that went nowhere is not shown as
    // if it counted; a document the prepared run itself rests on (an intake's attached uploads: recorded as the run's
    // input, and marked "prepared") is in the case.
    const cur = await orgQuery(
      c,
      `SELECT producer, created_at, json_type(input_hashes_json, '$."' || ?2 || '"') IS NOT NULL AS has_doc FROM extraction_runs WHERE org_id = ?org AND case_id = ?1 AND is_current = 1`,
      d.case_id,
      docId,
    ).first<{ producer: string; created_at: string; has_doc: number }>();
    // A failed pipeline run starts no AI: nothing to say about it beyond the run's own failure.
    const ai = r.state === "error" ? null : await aiStatus(c.env, c.var.viewer.org, r, d.identity);
    // The case's last merge stored nothing (store/case-merge.ts recordRefusal: refused by the validator, gave up or
    // failed): the case still shows its older run. Timestamps only, all ISO in UTC. "case_refused" on a document whose
    // page reading or AI step finished after the current run was made and by the time the failed run was composed (the
    // reading was in it and is not in the case); "case_stale" on every other document of the case, since the overview
    // is older than the case's documents say.
    const refusal = await caseRefusal(c.env, c.var.viewer.org, d.case_id);
    const since = cur?.created_at ?? "";
    const readAt = out ? ([r.finished_at, ai?.state === "queued" || ai?.state === "running" ? null : ai?.finished_at].filter((x): x is string => !!x).sort().pop() ?? "") : "";
    const failed = !!refusal && refusal.at > since;
    // A reading no case run holds yet whose merge neither stored nor failed for this long: the merge never ran or never
    // ended (a merge that waits on the model stays well under it). Said as a failure rather than followed forever.
    const unmerged = readAt > since && d.state !== "prepared" && (!failed || readAt > refusal!.at);
    const lost = unmerged && Date.now() - Date.parse(readAt) > MERGE_LOST_MS;
    const left_out =
      cur && cur.producer !== "pipeline" && cur.producer !== "nis" && !cur.has_doc && d.state !== "prepared"
        ? "prepared_case"
        : (failed && readAt > since && readAt <= refusal!.at) || lost
          ? "case_refused"
          : failed
            ? "case_stale"
            : null;
    // This document's newest reading has ended and no case run holds it yet: its merge is still going (or its brief
    // step is), so the page keeps following it rather than stopping at "AI hotovo", also under an older failure's
    // "case_stale", which the merge's run clears.
    const merge_pending = left_out !== "prepared_case" && left_out !== "case_refused" && unmerged;
    const get = async (name: string) => (out ? ((await (await c.env.DOCS.get(`${r.output_prefix}${name}`))?.json<Record<string, unknown>>()) ?? null) : null);
    const reasons = r.readability_reasons_json ? (JSON.parse(r.readability_reasons_json) as string[]) : [];
    return c.json({
      document_id: docId,
      enabled: pipelineOn(c.env, c.var.viewer.org),
      unread_reason,
      left_out,
      merge_pending,
      run: {
        id: r.id, state: r.state, stage: r.stage, stage_cs: r.stage ? STAGE_CS[r.stage] ?? null : null, error_code: r.error_code, by: r.created_by_name, started_at: r.created_at, finished_at: r.finished_at,
        // Always labelled: this is the assistant's reading of the page by Tesseract, compared with the PDF text layer.
        label_cs: "Zpracováno pipeline bez AI (Tesseract a textová vrstva PDF); pozorování asistenta, ne dokumentace",
        pipeline_version: r.pipeline_version, container_versions: r.container_versions_json ? JSON.parse(r.container_versions_json) : null,
        stages: r.stages_json ? JSON.parse(r.stages_json) : [],
        page_count: r.page_count, readability: r.readability, readability_cs: r.readability ? READABILITY_CS[r.readability] ?? r.readability : null,
        readability_reasons_cs: reasons, readability_alert_cs: r.readability === "poor" || r.readability === "empty" ? POOR_COPY_CS : null,
        verify_count: r.verify_count, lab_points: r.lab_points, lab_unclear: r.lab_unclear,
        diff: r.diff_same === null ? null : { same: r.diff_same, verify: r.diff_verify, silent: r.diff_silent, missing: r.diff_missing },
      },
      labs: await get("labs.json"),
      diff_points: ((await get("diff.json")) as { points?: unknown } | null)?.points ?? null,
      ai,
    });
  })
  // Before a demo: the first call after a deploy waits for the container image (minutes); this brings up every
  // instance of the pool, since any case may land on any of them. An administrator of an org the pipeline runs for
  // ("Probudit čtečku stránek" in Administrace). The answer says how many instances answered, so the page can say
  // "ready" or "still starting" and ask again; one line in the access log either way.
  .post("/admin/pipeline/warm", async (c) => {
    label(c, "probuzení služby pro čtení stránek");
    assertCan(actorOf(c), "demo.reset");
    if (!pipelineOn(c.env, c.var.viewer.org)) throw off();
    // Each instance gets WARM_WAIT_MS: a cold one keeps starting after the timeout (the call woke it), and the answer
    // comes back before the page's own request times out, so the page can say "still starting" and ask again.
    const timeout = () => new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), WARM_WAIT_MS));
    const all = await Promise.allSettled(Array.from({ length: POOL_SIZE }, (_, i) => Promise.race([pageReader.healthz(c.env, `pool-${i}`), timeout()])));
    const up = all.filter((r) => r.status === "fulfilled" && r.value.ok) as PromiseFulfilledResult<{ ok: boolean; versions: unknown }>[];
    const ready = up.length === POOL_SIZE;
    await tx(c)
      .audit({ action: "pipeline.warm", what_cs: ready ? "probudil(a) službu pro čtení stránek (připravena)" : `probudil(a) službu pro čtení stránek (odpověděly ${up.length} ze ${POOL_SIZE} instancí)` })
      .commit();
    return answer(c, { ok: ready, ready: up.length, of: POOL_SIZE, versions: up[0]?.value.versions ?? null });
  });
