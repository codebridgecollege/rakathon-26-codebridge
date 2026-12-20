import { describe, expect, it } from "vitest";
import { mdtPanelOf } from "../src/mdt-panel";
import { unprocessedCase, type CaseData } from "../src/case-data";

const ref = { page: 1, quote: "q" };
const caseWith = (record: Partial<NonNullable<CaseData["record"]>>): CaseData => ({ ...unprocessedCase("f.pdf", "NO-1"), refs: [ref], record: record as CaseData["record"] });

describe("MDT side panel", () => {
  it("has nothing to show for an unprocessed case: every part is missing, never empty", () => {
    expect(mdtPanelOf(unprocessedCase("f.pdf", "NO-1"))).toEqual({ ps: null, exams: null, treatments: null, course: null, contraindications: null, comorbidities: null, allergies: null });
    expect(mdtPanelOf(null).ps).toBeNull();
  });

  it("builds the course: what is planned first, treatment and histology, only the newest scans", () => {
    const scan = (m: number) => ({ date: `${m}/2026`, date_sort: `2026-0${m}`, category: "imaging", title_cs: `CT ${m}`, text_cs: "" });
    const p = mdtPanelOf(caseWith({ timeline: [scan(1), scan(2), scan(3), scan(4),
      { date: "1/2020", date_sort: "2020-01", category: "surgery", title_cs: "Operace", text_cs: "" },
      { date: null, date_sort: null, category: "mdt", title_cs: "Seminář", text_cs: "", status: "planned" },
      { date: "1/2026", date_sort: "2026-01", category: "clinical", title_cs: "Kontrola", text_cs: "" }] as never }));
    expect(p.course?.map((e) => e.title)).toEqual(["Seminář", "CT 4", "CT 3", "CT 2", "Operace"]);
  });

  it("lists undated lines after the dated ones, newest report first, with their report's date", () => {
    const p = mdtPanelOf(
      caseWith({
        timeline: [
          { date: null, date_sort: null, report_date: "8.1.2026", report_date_sort: "2026-01-08", category: "imaging", title_cs: "MR z ledna", text_cs: "", status: "planned" },
          { date: "29.9.2026", date_sort: "2026-09-29", category: "imaging", title_cs: "MR", text_cs: "" },
          { date: null, date_sort: null, report_date: "6.10.2026", report_date_sort: "2026-10-06", category: "imaging", title_cs: "PET/CT z října", text_cs: "", status: "planned" },
        ] as never,
      }),
    );
    expect(p.exams?.map((e) => [e.title, e.report_date])).toEqual([
      ["MR", null],
      ["PET/CT z října", "6.10.2026"],
      ["MR z ledna", "8.1.2026"],
    ]);
  });

  it("splits the timeline into exams and treatment, newest first, undated last, and keeps partial dates", () => {
    const p = mdtPanelOf(
      caseWith({
        timeline: [
          { date: "4/2022", date_sort: "2022-04", category: "imaging", title_cs: "CT", text_cs: "" },
          { date: "2.6.2022", date_sort: "2022-06-02", category: "surgery", title_cs: "Nefrektomie", text_cs: "" },
          { date: null, date_sort: null, category: "imaging", title_cs: "RTG", text_cs: "" },
          { date: "1.1.2023", date_sort: "2023-01-01", category: "pathology", title_cs: "Histologie", text_cs: "" },
          { date: "1.1.2027", date_sort: "2027-01-01", category: "systemic", title_cs: "Everolimus", text_cs: "", status: "planned" },
          { date: "1.2.2023", date_sort: "2023-02-01", category: "clinical", title_cs: "Kontrola", text_cs: "" },
        ],
      }),
    );
    expect(p.exams?.map((e) => e.title)).toEqual(["Histologie", "CT", "RTG"]);
    expect(p.exams?.[1]?.date).toBe("4/2022");
    expect(p.treatments?.map((e) => [e.title, e.planned])).toEqual([["Everolimus", true], ["Nefrektomie", false]]);
  });

  it("reads the performance status from the exam, with its source, and says nothing when it is not stated", () => {
    expect(mdtPanelOf(caseWith({ status_praesens: { items: [{ what: "ecog", text_cs: "PS (ECOG) 1", refs: [0] }] } })).ps).toMatchObject({ text: "PS (ECOG) 1", source: ref });
    expect(mdtPanelOf(caseWith({ status_praesens: { items: [] } })).ps).toBeNull();
  });

  it("lists contraindications, comorbidities and allergies; an unextracted anamnesis stays missing", () => {
    const p = mdtPanelOf(
      caseWith({
        anamnesis: {
          FA_warnings: [{ term_cs: "Nesteroidní antiflogistika", comment_cs: "", refs: [0] }],
          OA: [{ term_cs: "Srdeční selhání", comment_cs: "EF 30 %", refs: [0] }, { term_cs: "Hypertenze", comment_cs: "", refs: [] }],
          AA: [],
        },
      }),
    );
    expect(p.contraindications?.[0]).toMatchObject({ text: "Nesteroidní antiflogistika", source: ref });
    expect(p.comorbidities?.map((c) => c.text)).toEqual(["Srdeční selhání", "Hypertenze"]);
    expect(p.allergies).toEqual([]);
    expect(mdtPanelOf(caseWith({ anamnesis: null })).comorbidities).toBeNull();
  });

  it("keeps what the documents deny marked as denied: contraindications, comorbidities and timeline events", () => {
    const denied = { term_cs: "Lupus", comment_cs: "", negation_label: true, refs: [] };
    const p = mdtPanelOf(
      caseWith({
        anamnesis: { FA_warnings: [denied], OA: [denied] },
        timeline: [{ date: "1.1.2023", date_sort: "2023-01-01", category: "imaging", title_cs: "MTS", text_cs: "", negation_label: true }],
      }),
    );
    expect(p.contraindications?.[0]?.negated).toBe(true);
    expect(p.comorbidities?.[0]?.negated).toBe(true);
    expect(p.exams?.[0]?.negated).toBe(true);
  });
});
