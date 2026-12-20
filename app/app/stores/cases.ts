// The per-case data cache, with these rules:
// - keyed by the list row's file, as every per-case map is;
// - an entry is "absent", "loading", "ready" or "error"; creating one never starts a load, so a list or a calendar
//   card never causes an access;
// - one request per case load (the server logs "case.data" for it), never a prefetch;
// - a reply for an older request, a reset store or an evicted entry is dropped (gen counter and entry identity);
// - at most CASE_CACHE_MAX loaded cases stay in memory, the open one counted among them, and nothing goes to browser
//   storage.
// Nothing is ever "seeded" from the page itself.
import { defineStore } from "pinia";
import { reactive, ref } from "vue";
import { ApiError, type Extraction, type PatientRow } from "@codebridge/api-client";
import { EXTRACTION_SCHEMA } from "@codebridge/domain/extraction/types";
import { useApi } from "../lib/api";
import { usePatientsStore } from "./patients";

// It bounds how much patient data one tab holds. A privacy-for-convenience trade-off: a larger cache would make
// switching cases faster.
export const CASE_CACHE_MAX = 5;

// The server's reply as it comes: the case's codebridge.extraction/2 run (null for a case without one, which the screens
// show as "not processed") and its stored documents with their parts. fromExtraction() builds the screens' shape.
export type CaseData = { file: string; id: string; extraction: Extraction["data"]; documents: Extraction["documents"] };
export type CaseError = { code: string; status: number | null; message_cs: string | null; message_id: string | null };
export type CaseEntry = {
  state: "absent" | "loading" | "ready" | "error";
  data: CaseData | null;
  error: CaseError | null;
  gen: number;
  loadedAt: number;
  // The guideline layer of a full case (GET /cases/:id/guidance), loaded once when the case is shown; it lives in the
  // entry, so a reset or an eviction drops it with the case data.
  guide?: Guidance;
};
// The guidance reply as it comes, or the load's state. Typed loosely: its screens read it by name.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Guidance = { loading?: boolean; error?: { message_cs: string | null; message_id: string | null } } & Record<string, any>;

const unprocessed = (p: Pick<PatientRow, "file" | "id">): CaseData => ({ file: p.file, id: p.id, extraction: null, documents: [] });

// After a document's processing ends, the case merge composes the case run a few seconds later (ProcessCaseWorkflow,
// with the brief where the model runs). The case is read again every REFRESH_MS until that run is there, at most
// REFRESH_POLLS times; each read is a logged "case.data" access, so the bound keeps the log short.
const REFRESH_MS = 3000;
const REFRESH_POLLS = 30;

// The reply's run in the screens' shape, or the error that refuses it: data is null (no run, or a run in the old
// format) or a codebridge.extraction/2 run. Anything else is an error on the case, never data that merely looks valid.
function dataOf(p: Pick<PatientRow, "file" | "id">, ex: Extraction): CaseData {
  const d = ex.data ?? null;
  if (d !== null && (typeof d !== "object" || d.schema !== EXTRACTION_SCHEMA || !Array.isArray(d.facts))) throw new ApiError("bad_shape", 200, null, "case-data-bad-shape");
  return { file: p.file, id: p.id, extraction: d, documents: Array.isArray(ex.documents) ? ex.documents : [] };
}

export const useCasesStore = defineStore("cases", () => {
  const entries = reactive(new Map<string, CaseEntry>());
  // The case on screen (S.pid): never evicted, and the only one whose late reply may change the screen.
  const openFile = ref<string | null>(null);
  // Injectable for tests, so eviction order is deterministic.
  let now = () => Date.now();

  // The entry of a case, created as "absent". It starts no load, but creating the entry writes to the reactive map, so
  // render code reads with readyData() or stateOf(), which never write.
  function caseOf(file: string): CaseEntry {
    let e = entries.get(file);
    if (!e) {
      entries.set(file, { state: "absent", data: null, error: null, gen: 0, loadedAt: 0 });
      e = entries.get(file)!;
    }
    return e;
  }

  // The case data when it is loaded, else null. Never starts a load.
  function readyData(file: string | null | undefined): CaseData | null {
    const e = file ? entries.get(file) : undefined;
    return e && e.state === "ready" ? e.data : null;
  }

  // Whether the case runs on prepared data (a fixture run): the case merge leaves such a case alone, so documents
  // uploaded to it are stored and read but never reach its overview (store/case-merge.ts on the server).
  function runsOnPrepared(file: string | null | undefined): boolean {
    const p = readyData(file)?.extraction?.run.producer;
    return !!p && p !== "pipeline" && p !== "nis";
  }

  // The state of a case for a view: "absent" without creating an entry.
  function stateOf(file: string | null | undefined): CaseEntry["state"] {
    return (file && entries.get(file)?.state) || "absent";
  }

  function setReady(file: string, data: CaseData) {
    // Updated in place, so a pending load of other parts (guidance, later) still finds its entry.
    Object.assign(caseOf(file), { state: "ready", data, error: null, loadedAt: now() });
  }

  // Starts what the case needs to show. Idempotent: a loading, ready or failed entry is left as it is; a failed one
  // reloads only through retry().
  function ensureCase(p: PatientRow): Promise<void> | void {
    const e = caseOf(p.file);
    if (e.state !== "absent") return;
    if (p.processing === "none") {
      setReady(p.file, unprocessed(p));
      // The entry this request belongs to: a reset (user switch) or an eviction makes a new one, which a late reply
      // must not fill.
      const mine = entries.get(p.file);
      // Ready at once, with no run; the files uploaded to it are read from the server too, so the Dokumenty tab lists them
      // (before, a patient nothing had processed never showed what was uploaded).
      // The list row may be older than the case: a run composed since (a document processed after the list loaded) is
      // shown as soon as the reply has it, and the row learns the new processing level.
      return useApi()
        .extraction(p.id)
        .then((ex) => {
          const cur = entries.get(p.file);
          if (!cur || cur !== mine || cur.state !== "ready" || !cur.data || cur.data.extraction !== null) return;
          const data = dataOf(p, ex);
          cur.data = data.extraction ? data : { ...cur.data, documents: data.documents };
          syncRow(p, ex);
        })
        .catch(() => {});
    }
    return loadCase(p);
  }

  async function loadCase(p: PatientRow): Promise<void> {
    const e = caseOf(p.file);
    const gen = ++e.gen;
    e.state = "loading";
    e.error = null;
    let data: CaseData | null = null;
    let err: ApiError | null = null;
    try {
      const ex = await useApi().extraction(p.id);
      data = dataOf(p, ex);
      syncRow(p, ex);
    } catch (x) {
      err = x instanceof ApiError ? x : new ApiError("network", 0, null, "api-error-network");
    }
    // A reply for an older request (a retry, a user switch, an eviction) must not overwrite newer state.
    if (e.gen !== gen || entries.get(p.file) !== e) return;
    if (err) {
      // A refusal shows on the case itself, never as "not processed".
      e.state = "error";
      e.error = { code: err.code || "network", status: err.status || null, message_cs: err.message_cs ?? null, message_id: err.message_id ?? null };
    } else {
      setReady(p.file, data!);
      evictOld();
    }
  }

  // The list row's processing level from the case's reply, so a patient that was "none" when the list loaded shows its
  // run in the list and on the next open, without reloading the whole list.
  function syncRow(p: Pick<PatientRow, "id">, ex: Extraction) {
    const row = usePatientsStore().byId(p.id);
    if (row && typeof ex.processing === "string" && ex.processing && row.processing !== ex.processing) row.processing = ex.processing;
  }

  // Cases being read again after a document's processing, with the time the run they wait for must be newer than.
  const refreshing = new Map<string, { since: string | null }>();

  /**
   * Reads a case again after one of its documents was processed (the reading without AI, or the AI part), without a
   * loading state, until the reply holds a run composed at or after `since` (null: the next reply will do), then shows
   * it. Only a case already loaded or failed is read: this never starts a first load (no prefetch). One loop per case;
   * a call while one runs only moves its `since` later. A reply for a reset, evicted or reloaded entry is dropped.
   */
  async function refreshCase(p: Pick<PatientRow, "file" | "id">, since: string | null): Promise<void> {
    const running = refreshing.get(p.file);
    if (running) {
      if (since && (!running.since || since > running.since)) running.since = since;
      return;
    }
    const job = { since };
    refreshing.set(p.file, job);
    try {
      for (let i = 0; i < REFRESH_POLLS; i++) {
        const e = entries.get(p.file);
        if (!e || (e.state !== "ready" && e.state !== "error")) return;
        const gen = e.gen;
        let data: CaseData | null = null;
        let at = "";
        try {
          const ex = await useApi().extraction(p.id);
          data = dataOf(p, ex);
          at = ex.run?.created_at ?? "";
          syncRow(p, ex);
        } catch {
          // A failed read keeps what is shown; the next round tries again.
          data = null;
        }
        if (entries.get(p.file) !== e || e.gen !== gen) return;
        const fresh = !job.since || at >= job.since;
        // The last round shows what the server has, fresh or not: the merge may not run for this case at all.
        if (data && (fresh || i === REFRESH_POLLS - 1)) {
          setReady(p.file, data);
          if (fresh) return;
        }
        await new Promise((r) => setTimeout(r, REFRESH_MS));
      }
    } finally {
      refreshing.delete(p.file);
    }
  }

  // "Zkusit znovu": the case and its guideline layer load again.
  function retry(p: PatientRow) {
    delete caseOf(p.file).guide;
    return loadCase(p);
  }

  // The guideline layer of a case, loaded once. The server logs "guidance.load"
  // for it. A failed request keeps its message, so the panel says so instead of a spinner that never ends.
  async function ensureGuidance(p: PatientRow): Promise<void> {
    const e = entries.get(p.file);
    if (!e || e.guide) return;
    const gen = e.gen;
    e.guide = { loading: true };
    let res: Guidance;
    try {
      res = (await useApi().guidance(p.id)) as Guidance;
    } catch (x) {
      const err = x instanceof ApiError ? x : null;
      res = { error: { message_cs: err?.message_cs ?? null, message_id: err?.message_id ?? "patient-guide-load-failed" } };
    }
    // A reply for a store that was reset since (user switch) or a newer request must not land in the current entry.
    if (entries.get(p.file) !== e || e.gen !== gen) return;
    e.guide = res;
  }

  // "Zkusit znovu" in the guideline panel: the next render loads it again.
  function retryGuidance(file: string) {
    const e = entries.get(file);
    if (e) delete e.guide;
  }

  // The loaded case that holds a reference's document: the case holding its document ID when it has one, else the
  // case filed under that key or holding a document of that file name. `prefer` (the case on screen) is asked first:
  // file names are the uploader's own, so another loaded case may hold a file of the same name, and its documents must
  // never name this case's sources. Only loaded cases are searched, so a reference never causes a load.
  function caseFileOfDoc(docFile: string | null | undefined, docId: string | null | undefined, prefer: string | null): string | null {
    const ready = [...entries].filter(([, e]) => e.state === "ready" && e.data);
    const order = [...ready.filter(([f]) => f === prefer), ...ready.filter(([f]) => f !== prefer)];
    if (docId) return order.find(([, e]) => e.data!.documents.some((x) => x.id === docId))?.[0] ?? null;
    if (!docFile) return null;
    return order.find(([f, e]) => f === docFile || e.data!.documents.some((x) => x.file === docFile))?.[0] ?? null;
  }

  // Keeps at most CASE_CACHE_MAX loaded cases, the open one counted among them; the oldest loads go first. An evicted
  // entry's gen is bumped so its in-flight reply cannot come back.
  function evictOld() {
    const loaded = [...entries].filter(([f, e]) => e.state === "ready" && f !== openFile.value).sort((a, b) => a[1].loadedAt - b[1].loadedAt);
    const keep = CASE_CACHE_MAX - (openFile.value && entries.get(openFile.value) ? 1 : 0);
    for (const [f, e] of loaded.slice(0, Math.max(0, loaded.length - keep))) {
      e.gen++;
      entries.delete(f);
    }
  }

  // Drops every entry (a user switch: the server's answer depends on the user). Bumping gen first makes any reply
  // still on its way stale, so it cannot write into the new store.
  function reset() {
    entries.forEach((e) => {
      e.gen++;
    });
    entries.clear();
  }

  function setOpen(file: string | null) {
    openFile.value = file;
  }

  function setClock(fn: () => number) {
    now = fn;
  }

  return { entries, openFile, caseOf, stateOf, readyData, runsOnPrepared, ensureCase, loadCase, refreshCase, retry, ensureGuidance, retryGuidance, caseFileOfDoc, evictOld, reset, setOpen, setClock };
});
