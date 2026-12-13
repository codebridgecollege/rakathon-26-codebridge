// The case cache must keep these semantics: no load without a
// request to show the case, one request per load, late replies dropped, at most five cases in memory.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { CASE_CACHE_MAX, useCasesStore } from "../app/stores/cases";
import { usePatientsStore } from "../app/stores/patients";
import { setApi } from "../app/lib/api";
import { deferred, mockApi, row } from "./helpers";

// The store only checks the reply's shape, so a run's top level is enough; the documents come along as sent.
const run = (id: string) => ({ schema: "codebridge.extraction/2", case_id: id, facts: [] });
const docs = [{ id: "d1", file: "x.pdf", page_count: 1, note_cs: null, parts: [] }];
const extraction = (id: string) => ({ case_id: id, processing: "full", run: { id: "r1" }, data: run(id), documents: docs });
const caseIdOf = (url: string) => decodeURIComponent(url.split("/")[3] ?? "");

beforeEach(() => {
  setActivePinia(createPinia());
});

describe("case cache", () => {
  it("creates an entry as absent and starts no request for it", () => {
    const m = mockApi({});
    setApi(m.api);
    const s = useCasesStore();
    expect(s.caseOf("1_pacient.pdf").state).toBe("absent");
    expect(s.readyData("1_pacient.pdf")).toBeNull();
    expect(m.calls).toHaveLength(0);
  });

  it("loads a processed case once, however often it is ensured", async () => {
    const m = mockApi({ "/cases/NO-001/extraction": extraction("NO-001") });
    setApi(m.api);
    const s = useCasesStore();
    const p = row(1);
    await Promise.all([s.ensureCase(p), s.ensureCase(p)]);
    await s.ensureCase(p);
    expect(m.calls).toHaveLength(1);
    expect(s.caseOf(p.file).state).toBe("ready");
    expect(s.readyData(p.file)).toEqual({ file: p.file, id: "NO-001", extraction: run("NO-001"), documents: docs });
  });

  it("marks an unprocessed case ready at once, then lists the files uploaded to it", async () => {
    const m = mockApi({ "/cases/NO-002/extraction": { case_id: "NO-002", processing: "none", run: null, data: null, documents: docs } });
    setApi(m.api);
    const s = useCasesStore();
    const done = s.ensureCase(row(2, { processing: "none" }));
    expect(s.readyData("2_pacient.pdf")).toEqual({ file: "2_pacient.pdf", id: "NO-002", extraction: null, documents: [] });
    await done;
    expect(s.readyData("2_pacient.pdf")).toEqual({ file: "2_pacient.pdf", id: "NO-002", extraction: null, documents: docs });
    expect(m.calls).toHaveLength(1);
  });

  it("shows the run of a case the list still calls unprocessed, and updates the list row", async () => {
    const m = mockApi({ "/cases/NO-002/extraction": { ...extraction("NO-002"), processing: "partial" } });
    setApi(m.api);
    const s = useCasesStore();
    const p = row(2, { processing: "none" });
    usePatientsStore().replace([p], 1);
    await s.ensureCase(p);
    expect(s.readyData(p.file)?.extraction).toEqual(run("NO-002"));
    expect(usePatientsStore().byId("NO-002")!.processing).toBe("partial");
  });

  it("reads a loaded case again after a document's processing, never a case not loaded, one loop per case", async () => {
    vi.useFakeTimers();
    try {
      let n = 0;
      const m = mockApi({ "/cases/NO-001/extraction": () => ({ ...extraction("NO-001"), run: { id: "r", created_at: ++n < 2 ? "2026-12-13T10:00:00Z" : n === 2 ? "2026-12-13T10:00:35Z" : "2026-12-13T10:01:00Z" } }) });
      setApi(m.api);
      const s = useCasesStore();
      const p = row(1);
      // Not loaded: nothing is read (no prefetch).
      await s.refreshCase(p, null);
      expect(m.calls).toHaveLength(0);
      await s.ensureCase(p);
      expect(m.calls).toHaveLength(1);
      const first = s.refreshCase(p, "2026-12-13T10:00:30Z");
      // A second call while one runs joins it and moves its time later: the first reply (10:00:35) is new enough for the
      // first call, not for the second, so the case is read once more.
      await s.refreshCase(p, "2026-12-13T10:00:40Z");
      await vi.advanceTimersByTimeAsync(3000);
      await first;
      expect(m.calls).toHaveLength(3);
      expect(s.caseOf(p.file).state).toBe("ready");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an unprocessed case ready when the server cannot be asked", async () => {
    const m = mockApi({});
    setApi(m.api);
    const s = useCasesStore();
    await s.ensureCase(row(2, { processing: "none" }));
    expect(s.caseOf("2_pacient.pdf").state).toBe("ready");
    expect(s.readyData("2_pacient.pdf")?.documents).toEqual([]);
  });

  it("keeps a refusal on the case with the server's message, and does not retry by itself", async () => {
    const m = mockApi({ "/cases/NO-003/extraction": [403, { error: { code: "not_member", message_cs: "Nejste v týmu tohoto případu." } }] });
    setApi(m.api);
    const s = useCasesStore();
    await s.ensureCase(row(3));
    expect(s.caseOf("3_pacient.pdf")).toMatchObject({ state: "error", error: { code: "not_member", status: 403, message_cs: "Nejste v týmu tohoto případu." } });
    await s.ensureCase(row(3));
    expect(m.calls).toHaveLength(1);
    await s.retry(row(3));
    expect(m.calls).toHaveLength(2);
  });

  it("drops a reply that arrives after a reset (user switch)", async () => {
    const held = deferred<unknown>();
    const m = mockApi({ "/cases/NO-004/extraction": () => held.promise });
    setApi(m.api);
    const s = useCasesStore();
    const load = s.ensureCase(row(4));
    s.reset();
    held.resolve(extraction("NO-004"));
    await load;
    expect(s.entries.has("4_pacient.pdf")).toBe(false);
  });

  it("lets only the newest of two requests for a case land", async () => {
    const first = deferred<unknown>();
    let n = 0;
    const m = mockApi({ "/cases/NO-005/extraction": () => (++n === 1 ? first.promise : [403, { error: { code: "not_member", message_cs: "x" } }]) });
    setApi(m.api);
    const s = useCasesStore();
    const a = s.loadCase(row(5));
    await s.retry(row(5));
    first.resolve(extraction("NO-005"));
    await a;
    expect(s.caseOf("5_pacient.pdf").state).toBe("error");
  });

  it(`keeps at most ${CASE_CACHE_MAX} loaded cases, the open one included, dropping the oldest load`, async () => {
    const m = mockApi(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`/cases/NO-00${i + 1}/extraction`, (u: string) => extraction(caseIdOf(u))])));
    setApi(m.api);
    const s = useCasesStore();
    let t = 0;
    s.setClock(() => ++t);
    s.setOpen("1_pacient.pdf");
    for (let i = 1; i <= 7; i++) await s.ensureCase(row(i));
    const kept = [...s.entries.keys()];
    expect(kept).toHaveLength(CASE_CACHE_MAX);
    // The open case stays although it loaded first; the oldest of the others go.
    expect(kept).toContain("1_pacient.pdf");
    expect(kept).not.toContain("2_pacient.pdf");
    expect(kept).not.toContain("3_pacient.pdf");
    expect(kept).toContain("7_pacient.pdf");
  });

  it("drops the late reply of an evicted case", async () => {
    // Case 9 loads, a retry is held back, and six newer loads evict it; the held reply must not bring it back.
    let n9 = 0;
    const held = deferred<unknown>();
    const m = mockApi({
      "/cases/NO-009/extraction": () => (++n9 === 1 ? extraction("NO-009") : held.promise),
      ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`/cases/NO-00${i + 1}/extraction`, (u: string) => extraction(caseIdOf(u))])),
    });
    setApi(m.api);
    const s = useCasesStore();
    let t = 0;
    s.setClock(() => ++t);
    await s.ensureCase(row(9));
    const late = s.retry(row(9));
    // Eviction drops ready entries only, and a loading one has its request in flight, so a ready entry with a request
    // on its way is what a later per-entry load (the guideline layer) produces. The test builds that state by hand,
    // then loads six newer cases.
    Object.assign(s.caseOf("9_pacient.pdf"), { state: "ready", loadedAt: 0 });
    for (let i = 1; i <= 6; i++) await s.ensureCase(row(i));
    expect(s.entries.has("9_pacient.pdf")).toBe(false);
    held.resolve(extraction("NO-009"));
    await late;
    expect(s.entries.has("9_pacient.pdf")).toBe(false);
  });

  it("refuses a reply of unknown shape instead of showing it as data", async () => {
    const m = mockApi({ "/cases/NO-008/extraction": { data: { something: 1 } } });
    setApi(m.api);
    const s = useCasesStore();
    await s.ensureCase(row(8));
    expect(s.caseOf("8_pacient.pdf")).toMatchObject({ state: "error", error: { code: "bad_shape", message_id: "case-data-bad-shape" } });
    expect(s.readyData("8_pacient.pdf")).toBeNull();
  });

  it("refuses a reply in the old format ({ case, extra }) instead of showing it as data", async () => {
    const m = mockApi({ "/cases/NO-007/extraction": { data: { case: { file: "x" }, extra: {} } } });
    setApi(m.api);
    const s = useCasesStore();
    await s.ensureCase(row(7));
    expect(s.caseOf("7_pacient.pdf")).toMatchObject({ state: "error", error: { code: "bad_shape" } });
  });

  it("reads a case's state without creating an entry", () => {
    setApi(mockApi({}).api);
    const s = useCasesStore();
    expect(s.stateOf("1_pacient.pdf")).toBe("absent");
    expect(s.entries.size).toBe(0);
  });
});
