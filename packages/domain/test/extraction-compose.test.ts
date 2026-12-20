// The composed views (src/extraction/compose.ts): one line per event, grouping the facts that belong together, in
// words the facts back. Every composed run must pass the validator, whose backing check rejects a line that adds a
// date, number, negation or side its facts do not hold.
import { describe, expect, it } from "vitest";
import { composeViews, validateRun, writtenSort, type DocumentSource, type ExtractionRun, type Fact, type FactDate } from "../src/extraction/index";
import run10 from "../../../fixtures/data/runs/NO-010.json";
import runS01 from "../../../fixtures/data/runs/NO-S01.json";
import runS02 from "../../../fixtures/data/runs/NO-S02.json";

const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x));

function date(as_written: string | null): FactDate {
  if (!as_written) return { as_written: null, precision: null, sort: null };
  const sort = writtenSort(as_written)!;
  return { as_written, precision: sort.length === 10 ? "day" : sort.length === 7 ? "month" : "year", sort };
}

let n = 0;
function fact<K extends Fact["kind"]>(kind: K, value: Extract<Fact, { kind: K }>["value"], over: Partial<Fact> = {}): Fact {
  n++;
  return {
    id: `f-${String(n).padStart(8, "0")}`,
    key: `k${n}`,
    kind,
    subject: "patient",
    value,
    date: date(null),
    status: "documented",
    negated: false,
    not_stated: [],
    origin: "document",
    certainty: "clear",
    codes: [],
    note: null,
    quarantined: false,
    sources: ["s1"],
    ...over,
  } as Fact;
}

const therapy = (regimen: string, start: string | null, over: Partial<Fact> = {}, stop: string | null = null, line: number | null = null) =>
  fact("systemic_therapy", { regimen, line, start, stop, reason_stopped: null, text: null }, { date: date(start), status: "done", ...over });

const source: DocumentSource = { id: "s1", type: "document", document_id: "D1", part: null, page: 1, quote: "", quote_text: "pdf_text", anchor: null, reported_as: "original", identity: "matches", reading_check: null };

/** A whole run around the facts, so the validator can judge the composed lines. */
function runOf(facts: Fact[]): ExtractionRun {
  // Keys must follow from the facts for the validator; these tests judge the lines, so the run uses the real keys.
  return {
    schema: "codebridge.extraction/2",
    case_id: "T",
    content_language: "cs",
    run: { id: "run-t", producer: "pipeline", created_at: "2026-10-19T00:00:00Z", stages: [], supersedes: null },
    documents: [{ document_id: "D1", sha256: null, parts: [] }],
    sources: [source],
    facts,
    checks: [],
    alerts: [],
    brief: null,
    question_draft: null,
  };
}

const lineTexts = (facts: Fact[]) => composeViews({ facts }).onco_lines!.map((l) => l.text);

describe("composeViews", () => {
  it("passes the validator on every reference case composed from its facts alone", () => {
    for (const [id, r] of Object.entries({ "NO-010": run10, "NO-S01": runS01, "NO-S02": runS02 })) {
      const run = copy(r) as unknown as ExtractionRun;
      run.views = composeViews(run);
      expect(validateRun(run).issues, id).toEqual([]);
      expect(run.views.onco_lines!.length, id).toBeGreaterThan(0);
    }
  });

  it("joins a treatment line with its later dose change, its stop and its toxicity, and notes a missing stop date", () => {
    const start = therapy("sunitinib 50 mg denně", "27.1.2026", {}, null, 2);
    const reduced = therapy("sunitinib 37,5 mg", "25.2.2026");
    const stopped = therapy("léčba sunitinibem ukončena", null, { status: "stopped" });
    const tox = fact("adverse_event", { text: "trombocytopenie", grade: "G2-3", related_therapy: "sunitinib" });
    const views = composeViews({ facts: [stopped, tox, reduced, start] });
    const line = views.onco_lines!.find((l) => l.category === "systemic")!;
    expect(line.facts.sort()).toEqual([start.id, reduced.id, stopped.id, tox.id].sort());
    expect(line.status).toBe("stopped");
    expect(line.text).toBe("2. linie sunitinib 50 mg denně, od 27.1.2026; dále sunitinib 37,5 mg od 25.2.2026, léčba sunitinibem ukončena; toxicita: trombocytopenie");
    expect(line.note).toBe("Datum ukončení neuvedeno v dostupné dokumentaci.");
    expect(line.date.as_written).toBe("27.1.2026");
  });

  it("keeps a combination apart from its single drug and lines of different number apart", () => {
    const combo = therapy("nivolumab + ipilimumab", "27.3.2023");
    const maintenance = therapy("nivolumab 240 mg q2w", "27.6.2023", { status: "stopped" }, "29.12.2025");
    expect(lineTexts([combo, maintenance])).toEqual(["nivolumab + ipilimumab, od 27.3.2023", "nivolumab 240 mg q2w, od 27.6.2023, do 29.12.2025"]);
    expect(lineTexts([therapy("everolimus", "3.9.2026", {}, null, 3), therapy("everolimus", "1.10.2026", {}, null, 4)])).toHaveLength(2);
  });

  it("puts a surgery's histology and a same-day metastasis finding on the surgery's line", () => {
    const op = fact("procedure", { name: "exstirpace paraaortální uzliny vlevo", region: null, text: null }, { date: date("25.10.2022"), status: "done" });
    const h = fact("histology", { specimen: "uzlina", result_text: "metastáza světlobuněčného karcinomu", tumour_type: null, grade: "G2" }, { date: date("25.10.2022") });
    const brain = fact("metastasis", { site: "mozeček vpravo", status: "suspected", basis: "imaging", text: null }, { date: date("25.10.2022") });
    const views = composeViews({ facts: [op, h, brain] });
    expect(views.onco_lines!.map((l) => [l.category, l.text])).toEqual([
      ["surgery", "exstirpace paraaortální uzliny vlevo; histologie: metastáza světlobuněčného karcinomu, G2"],
      ["imaging", "suspektní metastáza: mozeček vpravo"],
    ]);
  });

  it("never puts a histology of another specimen on a surgery's line", () => {
    const liver = fact("procedure", { name: "biopsie jater", region: null, text: null }, { date: date("1.3.2026"), status: "done" });
    const colo = fact("procedure", { name: "koloskopie s polypektomií", region: null, text: null }, { date: date("1.3.2026"), status: "done" });
    const polyp = fact("histology", { specimen: "polyp colon", result_text: "tubulární adenom", tumour_type: null, grade: null }, { date: date("1.3.2026") });
    const noSpecimen = fact("histology", { specimen: null, result_text: "adenokarcinom", tumour_type: null, grade: null }, { date: date("1.3.2026") });
    const lines = composeViews({ facts: [liver, colo, polyp, noSpecimen] }).timeline!;
    expect(lines.find((l) => l.facts.includes(liver.id))!.facts).toEqual([liver.id]);
    // Two procedures that day and no specimen: the histology cannot be placed, so it stands on its own.
    expect(lines.find((l) => l.facts.includes(noSpecimen.id))!.facts).toEqual([noSpecimen.id]);
  });

  it("never lets a planned or requested item share a line with what was done", () => {
    const op = fact("procedure", { name: "nefrektomie vlevo", region: null, text: null }, { date: date("1.3.2026"), status: "planned" });
    const biopsy = fact("histology", { specimen: "nefrektomie vlevo", result_text: "světlobuněčný karcinom", tumour_type: null, grade: null }, { date: date("1.3.2026") });
    const start = therapy("sunitinib 50 mg denně", "1.2.2026");
    const planned = therapy("sunitinib 37,5 mg", "1.3.2026", { status: "planned" });
    const lines = composeViews({ facts: [op, biopsy, start, planned] }).onco_lines!;
    expect(lines.map((l) => [l.facts.length, l.status])).toEqual([
      [1, "done"],
      [1, "planned"],
      [1, "planned"],
    ]);
  });

  it("keeps two drugs apart even when their statements start with the same verb", () => {
    const a = therapy("snížení dávky sunitinibu", "1.3.2026");
    const b = therapy("snížení dávky pazopanibu", "1.6.2026");
    expect(lineTexts([a, b])).toHaveLength(2);
    // Prose with "a" is not a combination: the adjuvant phase continues the temozolomide line.
    expect(lineTexts([therapy("temozolomid", "12.1.2026", {}, null, 1), therapy("adjuvantní temozolomid, 4., 5. a 6. cyklus", "23.3.2026", {}, null, 1)])).toHaveLength(1);
  });

  it("keeps a rechallenge after a documented stop on its own line, and takes the stop only as a date", () => {
    const first = therapy("sunitinib", "1.1.2020", { status: "stopped" }, "3.3.2021");
    const again = therapy("sunitinib", "5.5.2024");
    expect(composeViews({ facts: [first, again] }).onco_lines!.map((l) => l.status)).toEqual(["stopped", "done"]);
    const phase = therapy("temozolomid", "12.1.2026", { status: "stopped" }, "po ukončení");
    const line = composeViews({ facts: [phase] }).onco_lines![0]!;
    expect(line.text).toBe("temozolomid, od 12.1.2026");
    expect(line.note).toBe("Datum ukončení neuvedeno v dostupné dokumentaci.");
    const paused = therapy("everolimus", "3.9.2026", { status: "interrupted" });
    expect(composeViews({ facts: [paused] }).onco_lines![0]!.note).toBeNull();
  });

  it("puts a toxicity on the line of exactly its therapy and within its dates, else on no line", () => {
    const combo = therapy("nivolumab + ipilimumab", "27.3.2023", { status: "stopped" }, "17.4.2023");
    const maint = therapy("nivolumab 240 mg q2w", "27.6.2023");
    const hepatitis = fact("adverse_event", { text: "hepatitida", grade: "G3", related_therapy: "nivolumab" }, { date: date("1.3.2025") });
    const early = fact("adverse_event", { text: "kolitida", grade: null, related_therapy: "pembrolizumab" }, { date: date("1.1.2025") });
    const pembro = therapy("pembrolizumab", "1.6.2026");
    const lines = composeViews({ facts: [combo, maint, hepatitis, early, pembro] }).onco_lines!;
    expect(lines.find((l) => l.facts.includes(hepatitis.id))!.facts[0]).toBe(maint.id);
    expect(lines.some((l) => l.facts.includes(early.id))).toBe(false);
  });

  it("keeps the facts' own notes and labels a suspected diagnosis", () => {
    const ct = fact("imaging", { modality: "CT", region: "hrudník", finding_text: "ložisko", response: null }, { date: date("1.3.2026"), status: "done", note: "Datum dle souhrnu zprávy." });
    expect(composeViews({ facts: [ct] }).onco_lines![0]!.note).toBe("Datum dle souhrnu zprávy.");
    const dx = fact("diagnosis", { text: "karcinom plic", disease_status: "suspected", primary: true }, { date: date("1.3.2026") });
    expect(composeViews({ facts: [dx] }).timeline![0]!.text).toBe("karcinom plic (podezření)");
  });

  it("labels a recorded negative whose words hold no negation, and keeps planned lines planned", () => {
    const pe = fact("imaging", { modality: "CT angiografie", region: "plicnice", finding_text: "plicní embolie", response: null }, { date: date("10.2.2026"), status: "done", negated: true });
    const plan = fact("plan", { what: "kontrolní CT", when_as_written: null }, { status: "planned" });
    const views = composeViews({ facts: [pe, plan] });
    expect(views.onco_lines!.map((l) => [l.text, l.status])).toEqual([
      ["CT angiografie plicnice: plicní embolie (negativní nález)", "done"],
      ["kontrolní CT", "planned"],
    ]);
    const run = runOf([pe, plan]);
    run.facts = run.facts.map((f) => ({ ...f, key: "" }));
    run.views = views;
    expect(validateRun(run).issues.filter((i) => i.path.startsWith("/views"))).toEqual([]);
  });

  it("leaves out quarantined facts and a relative's history, and is deterministic", () => {
    const own = therapy("everolimus", "3.9.2026");
    const other = fact("imaging", { modality: "CT", region: "játra", finding_text: "metastázy", response: null }, { date: date("24.9.2026"), status: "done", quarantined: true });
    const mother = fact("family_history", { relation: "matka", condition: "karcinom prsu" }, { subject: "relative" });
    const a = composeViews({ facts: [own, other, mother] });
    expect(a.timeline!.flatMap((l) => l.facts)).toEqual([own.id]);
    expect(composeViews({ facts: [mother, other, own] })).toEqual(a);
  });

  it("notes an older value a newer fact of the same slot replaces, without judging the change", () => {
    const older = fact("metastasis", { site: "mozeček", status: "suspected", basis: "imaging", text: null }, { date: date("14.9.2026") });
    const newer = fact("metastasis", { site: "mozeček", status: "confirmed", basis: "histology", text: null }, { date: date("1.10.2026") });
    const lines = composeViews({ facts: [older, newer] }).onco_lines!;
    expect(lines.map((l) => l.note)).toEqual(["Novější údaj téhož druhu z 1.10.2026.", null]);
    // A newer value of a metastasis on an exam's line does not mark the exam itself as outdated.
    const ct = fact("imaging", { modality: "MR", region: "mozeček", finding_text: "ložisko", response: null }, { date: date("14.9.2026"), status: "done" });
    const onExam = composeViews({ facts: [ct, older, newer] }).onco_lines!;
    expect(onExam.find((l) => l.facts.includes(ct.id))!.note).toBeNull();
  });
});

describe("composeViews, repeats of one event", () => {
  const visit = (n: number): DocumentSource => ({ ...source, id: `s${n}`, part: `D1/p${n}`, reported_as: n === 1 ? "original" : "cited" });
  /** A run whose facts each come from another visit's report, with keys left to the validator's own check of lines. */
  const validLines = (facts: Fact[]) => {
    const run = runOf(facts);
    run.sources = [source, visit(1), visit(2), visit(3)];
    run.facts = run.facts.map((f) => ({ ...f, key: "" }));
    run.views = composeViews(run);
    return validateRun(run).issues.filter((i) => i.path.startsWith("/views"));
  };

  it("shows a surgery and its histology that three visits restate as one line, resting on every visit's fact", () => {
    const d = date("7.12.2023");
    const first = fact("procedure", { name: "laparoskopická pravostranná hemikolektomie s lymfadenektomií", region: null, text: null }, { date: d, status: "done", sources: ["s1"] });
    const second = fact("procedure", { name: "pravostranná hemikolektomie s lymfadenektomií, anastomóza", region: null, text: null }, { date: d, status: "done", sources: ["s2"] });
    const third = fact("procedure", { name: "pravostranná hemikolektomie", region: null, text: null }, { date: d, status: "documented", sources: ["s3"] });
    const h1 = fact("histology", { specimen: "hemikolektomie", result_text: "adenokarcinom", tumour_type: null, grade: "G2" }, { date: d, key: "histology|hemikolektomie|2023-12-07", sources: ["s1"] });
    const h2 = fact("histology", { specimen: "hemikolektomie", result_text: "adenokarcinom", tumour_type: null, grade: "G2" }, { date: d, key: "histology|hemikolektomie|2023-12-07#2", sources: ["s2"] });
    const facts = [third, h2, second, h1, first];
    const lines = composeViews({ facts }).timeline!;
    expect(lines).toHaveLength(1);
    expect(lines[0]!.facts.sort()).toEqual(facts.map((f) => f.id).sort());
    // The fullest statement leads; every other wording follows, only a word-for-word repeat (the second histology) is
    // left out, so an excerpt that might go on differently is never hidden.
    expect(lines[0]!.title).toBe("laparoskopická pravostranná hemikolektomie s lymfadenektomií");
    expect(lines[0]!.text).toBe("pravostranná hemikolektomie s lymfadenektomií, anastomóza; pravostranná hemikolektomie; histologie: adenokarcinom, G2");
    expect(validLines(facts)).toEqual([]);
  });

  it("keeps a treatment line two visits restate as one step, not as a dose change", () => {
    const a = therapy("FOLFOX", "1.2.2025", { key: "systemic_therapy|folfox|line:none|start:1.2.2025", sources: ["s1"] });
    const b = therapy("FOLFOX", "1.2.2025", { key: "systemic_therapy|folfox|line:none|start:1.2.2025#2", sources: ["s2"] });
    const lines = composeViews({ facts: [a, b] }).onco_lines!;
    expect(lines.map((l) => [l.text, l.facts.length])).toEqual([["FOLFOX, od 1.2.2025", 2]]);
  });

  it("keeps apart what differs between reports: site, dose, side, negation and the undated decisions of one body", () => {
    const d = date("3.4.2025");
    const chest = fact("imaging", { modality: "CT", region: "hrudník", finding_text: "bez ložiskových změn", response: null }, { date: d, status: "done" });
    const belly = fact("imaging", { modality: "CT", region: "břicho", finding_text: "bez ložiskových změn", response: null }, { date: d, status: "done" });
    expect(composeViews({ facts: [chest, belly] }).timeline).toHaveLength(2);
    const rt50 = fact("radiotherapy", { target: "pánev", dose: "50 Gy", fractions: "25 frakcí", text: null }, { date: d, status: "done" });
    const rt45 = fact("radiotherapy", { target: "pánev", dose: "45 Gy", fractions: "25 frakcí", text: null }, { date: d, status: "done" });
    expect(composeViews({ facts: [rt50, rt45] }).timeline).toHaveLength(2);
    const done = fact("procedure", { name: "kolonoskopie s biopsií", region: null, text: null }, { date: d, status: "done" });
    const planned = fact("procedure", { name: "kolonoskopie s biopsií", region: null, text: null }, { date: d, status: "planned" });
    expect(composeViews({ facts: [done, planned] }).timeline).toHaveLength(2);
    const met = fact("metastasis", { site: "játra", status: "confirmed", basis: "imaging", text: "metastázy v játrech" }, { date: d });
    const noMet = fact("metastasis", { site: "játra", status: "confirmed", basis: "imaging", text: "metastázy v játrech" }, { date: d, negated: true });
    expect(composeViews({ facts: [met, noMet] }).timeline).toHaveLength(2);
    // Two undated decisions of the tumour board share a key ("decision|koc|undated") and are still two decisions.
    const nivo = fact("decision", { body: "koc", body_as_written: "KOC komise", text: "indikováno podání nivolumabu s ipilimumabem, 4 cykly; schváleno" }, { key: "decision|koc|undated" });
    const evero = fact("decision", { body: "koc", body_as_written: "KOC komise", text: "indikován everolimus; schváleno" }, { key: "decision|koc|undated#2" });
    expect(composeViews({ facts: [nivo, evero] }).timeline).toHaveLength(2);
    // An abbreviation or a drug name the other statement does not give is another exam or another decision.
    const ct = fact("plan", { what: "kontrola za 3 měsíce s CT hrudníku", when_as_written: null }, { date: d, status: "planned" });
    const cea = fact("plan", { what: "kontrola za 3 měsíce s CEA hrudníku", when_as_written: null }, { date: d, status: "planned" });
    expect(composeViews({ facts: [ct, cea] }).timeline).toHaveLength(2);
    // Two histologies of one specimen and no date are not one event by their key alone.
    const h1 = fact("histology", { specimen: "biopsie", result_text: "adenokarcinom", tumour_type: null, grade: null }, { key: "histology|biopsie|undated" });
    const h2 = fact("histology", { specimen: "biopsie", result_text: "adenom", tumour_type: null, grade: null }, { key: "histology|biopsie|undated#2" });
    expect(composeViews({ facts: [h1, h2] }).timeline).toHaveLength(2);
  });

  it("never joins two events through a chain of near matches", () => {
    const d = date("5.5.2025");
    // a ~ b and b ~ c (three of four words), but a and c share only two of four: c stays on its own line.
    const a = fact("plan", { what: "kontrolní CT hrudníku břicha pánve", when_as_written: null }, { date: d, status: "planned" });
    const b = fact("plan", { what: "kontrolní CT hrudníku břicha mozku", when_as_written: null }, { date: d, status: "planned" });
    const c = fact("plan", { what: "kontrolní CT hrudníku mozku krku", when_as_written: null }, { date: d, status: "planned" });
    const lines = composeViews({ facts: [a, b, c] }).timeline!;
    expect(lines.map((l) => l.facts.length).sort()).toEqual([1, 2]);
  });

  // The cases an adversarial review built against the first version of the rule.
  it("never hides a negative, a suspicion, a side or a line number behind another report", () => {
    const d = date("3.4.2025");
    const key = "imaging|ct|bricho|2025-04-03";
    const many = fact("imaging", { modality: "CT", region: "břicho", finding_text: "četná ložiska v játrech", response: null }, { date: d, status: "done", key });
    const none = fact("imaging", { modality: "CT", region: "břicho", finding_text: "bez ložisek v játrech", response: null }, { date: d, status: "done", key: `${key}#2` });
    expect(composeViews({ facts: [many, none] }).timeline).toHaveLength(2);
    const hkey = "histology|biopsie|2025-04-03";
    const suspect = fact("histology", { specimen: "biopsie", result_text: "podezření na adenokarcinom", tumour_type: null, grade: null }, { date: d, key: hkey });
    const proven = fact("histology", { specimen: "biopsie", result_text: "adenokarcinom", tumour_type: null, grade: "G2" }, { date: d, key: `${hkey}#2` });
    expect(composeViews({ facts: [suspect, proven] }).timeline).toHaveLength(2);
    const right = fact("procedure", { name: "laparoskopická pravostranná hemikolektomie s lymfadenektomií", region: null, text: null }, { date: d, status: "done" });
    const left = fact("procedure", { name: "laparoskopická levostranná hemikolektomie s lymfadenektomií", region: null, text: null }, { date: d, status: "done" });
    expect(composeViews({ facts: [right, left] }).timeline).toHaveLength(2);
    const bR = fact("procedure", { name: "core-cut biopsie pravého prsu", region: null, text: null }, { date: d, status: "done" });
    const bL = fact("procedure", { name: "core-cut biopsie levého prsu", region: null, text: null }, { date: d, status: "done" });
    expect(composeViews({ facts: [bR, bL] }).timeline).toHaveLength(2);
    const tkey = "systemic_therapy|nivolumab + ipilimumab|start:1.2.2025";
    const first = therapy("nivolumab + ipilimumab", "1.2.2025", { key: tkey }, null, 1);
    const second = therapy("nivolumab + ipilimumab", "1.2.2025", { key: `${tkey}#2` }, null, 2);
    const unnumbered = therapy("nivolumab + ipilimumab", "1.2.2025", { key: `${tkey}#3` });
    expect(composeViews({ facts: [first, second] }).onco_lines).toHaveLength(2);
    // Not one event: the unnumbered statement stays a step of the line, and the head keeps "1. linie".
    const lines = composeViews({ facts: [unnumbered, first] }).onco_lines!;
    expect(lines.map((l) => l.text)).toEqual(["1. linie nivolumab + ipilimumab, od 1.2.2025; dále nivolumab + ipilimumab od 1.2.2025"]);
  });

  it("keeps every number, grade and dose a repeat adds to the line", () => {
    const d = date("3.4.2025");
    const short = fact("histology", { specimen: "resekát", result_text: "adenokarcinom", tumour_type: null, grade: null }, { date: d, key: "histology|resekat|2025-04-03" });
    const full = fact("histology", { specimen: "resekát", result_text: "adenokarcinom, pT3 N1 (2/14)", tumour_type: null, grade: null }, { date: d, key: "histology|resekat|2025-04-03#2" });
    const h = composeViews({ facts: [short, full] }).timeline!;
    expect(h.map((l) => [l.title, l.facts.length])).toEqual([["adenokarcinom, pT3 N1 (2/14)", 2]]);
    const rt = fact("radiotherapy", { target: "pánev", dose: null, fractions: null, text: null }, { date: d, status: "done", key: "radiotherapy|panev|2025-04-03" });
    const rtFull = fact("radiotherapy", { target: "pánev", dose: "50 Gy", fractions: "25 fr", text: null }, { date: d, status: "done", key: "radiotherapy|panev|2025-04-03#2" });
    expect(composeViews({ facts: [rt, rtFull] }).timeline!.map((l) => [l.title, l.facts.length])).toEqual([["pánev, 50 Gy, 25 fr", 2]]);
  });

  it("never merges undated statements, and asks month-dated ones to say the same", () => {
    const colo = (n: number) => fact("procedure", { name: "kolonoskopie", region: null, text: null }, { status: "done", key: `procedure|kolonoskopie||undated${n > 1 ? `#${n}` : ""}` });
    expect(composeViews({ facts: [colo(1), colo(2)] }).timeline).toHaveLength(2);
    const plan = (n: number) => fact("plan", { what: "kontrola s CT hrudníku a břicha", when_as_written: "za 3 měsíce" }, { status: "planned", key: `plan|kontrola s ct hrudniku a bricha|za 3 mesice${n > 1 ? `#${n}` : ""}` });
    expect(composeViews({ facts: [plan(1), plan(2)] }).timeline).toHaveLength(2);
    const m = date("03/2024");
    const progress = fact("imaging", { modality: "CT", region: "hrudník", finding_text: "progrese plicních metastáz", response: null }, { date: m, status: "done", key: "imaging|ct|hrudnik|2024-03" });
    const stable = fact("imaging", { modality: "CT", region: "hrudník", finding_text: "stacionární nález plicních metastáz", response: null }, { date: m, status: "done", key: "imaging|ct|hrudnik|2024-03#2" });
    expect(composeViews({ facts: [progress, stable] }).timeline).toHaveLength(2);
    const dx = (n: number) => fact("diagnosis", { text: "adenokarcinom colon ascendens", disease_status: "confirmed_histology", primary: true }, { date: m, key: `dx${n}` });
    expect(composeViews({ facts: [dx(1), dx(2)] }).timeline).toHaveLength(1);
  });

  // The cases of the second review: a merge never hides a statement whose words are only rearranged.
  it("shows both reports when their words are the same but say something else", () => {
    const d = date("3.4.2025");
    const words = (l: { title: string | null; text: string }) => `${l.title} | ${l.text}`;
    const t31 = fact("histology", { specimen: "resekát", result_text: "adenokarcinom, pT3 N1", tumour_type: null, grade: null }, { date: d, key: "histology|resekat|2025-04-03" });
    const t13 = fact("histology", { specimen: "resekát", result_text: "adenokarcinom, pT1 N3", tumour_type: null, grade: null }, { date: d, key: "histology|resekat|2025-04-03#2" });
    expect(composeViews({ facts: [t31, t13] }).timeline!.map(words)).toEqual(["adenokarcinom, pT3 N1 | adenokarcinom, pT1 N3"]);
    const key = "imaging|ct|hrudnik|2025-04-03";
    const smaller = fact("imaging", { modality: "CT", region: "hrudník", finding_text: "ložisko v plíci 12 mm, dříve 20 mm", response: null }, { date: d, status: "done", key });
    const larger = fact("imaging", { modality: "CT", region: "hrudník", finding_text: "ložisko v plíci 20 mm, dříve 12 mm", response: null }, { date: d, status: "done", key: `${key}#2` });
    expect(composeViews({ facts: [smaller, larger] }).timeline!.map(words)).toEqual(["CT hrudník: ložisko v plíci 12 mm, dříve 20 mm | CT hrudník: ložisko v plíci 20 mm, dříve 12 mm"]);
    const bkey = "imaging|ct|bricho|2025-04-03";
    const liver = fact("imaging", { modality: "CT", region: "břicho", finding_text: "ložiska v játrech, bez ložisek v plicích", response: null }, { date: d, status: "done", key: bkey });
    const lungs = fact("imaging", { modality: "CT", region: "břicho", finding_text: "ložiska v plicích, bez ložisek v játrech", response: null }, { date: d, status: "done", key: `${bkey}#2` });
    expect(composeViews({ facts: [liver, lungs] }).timeline![0]!.text).toBe("CT břicho: ložiska v plicích, bez ložisek v játrech");
  });

  it("keeps month-dated statements apart unless their words are the same, and reads no side in \"právě\"", () => {
    const m = date("03/2024");
    const lungs = fact("imaging", { modality: "CT", region: "hrudník", finding_text: "plicní metastázy", response: null }, { date: m, status: "done", key: "imaging|ct|hrudnik|2024-03" });
    const more = fact("imaging", { modality: "CT", region: "hrudník", finding_text: "plicní metastázy, nově metastázy v játrech", response: null }, { date: m, status: "done", key: "imaging|ct|hrudnik|2024-03#2" });
    expect(composeViews({ facts: [lungs, more] }).timeline).toHaveLength(2);
    const d = date("3.4.2025");
    const a = fact("plan", { what: "kontrolní CT plic vlevo", when_as_written: null }, { date: d, status: "planned", key: "p1" });
    const b = fact("plan", { what: "kontrolní CT plic vlevo, právě objednáno", when_as_written: null }, { date: d, status: "planned", key: "p2" });
    expect(composeViews({ facts: [a, b] }).timeline).toHaveLength(1);
  });

  it("never hides a report whose words open another's, which may go on to negate them", () => {
    const d = date("3.4.2025");
    const key = "imaging|ct|bricho|2025-04-03";
    const seen = fact("imaging", { modality: "CT", region: "břicho", finding_text: "ložiska v játrech", response: null }, { date: d, status: "done", key });
    const denied = fact("imaging", { modality: "CT", region: "břicho", finding_text: "ložiska v játrech neprokazuje", response: null }, { date: d, status: "done", key: `${key}#2` });
    const [line] = composeViews({ facts: [seen, denied] }).timeline!;
    expect([line!.title, line!.text]).toEqual(["CT břicho: ložiska v játrech neprokazuje", "CT břicho: ložiska v játrech"]);
  });
});
