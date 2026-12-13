"""Splitting multi-document PDFs into parts, measured against the hand-labelled documents of the mock cases."""

import json
import re

import pytest

from conftest import MOCKS, PAGES, REPO
from page_reader import parts

GT_TYPE = {"ambulantní zpráva": "outpatient_report", "laboratorní výsledky": "lab_results", "histologie": "histology"}


def pages_of(patient: str) -> list[dict]:
    d = PAGES / patient
    ns = sorted(int(re.sub(r"\D", "", p.name.split(".")[0])) for p in d.glob("p*.tess.txt"))
    return [{"n": n, "text": (d / f"p{n}.tess.txt").read_text()} for n in ns]


def test_synthetic_samples_match_ground_truth():
    for patient in ("S01", "S02"):
        gt = json.loads((MOCKS / f"mock-case-{patient}.json").read_text())["documents"]
        got = parts.split(pages_of(f"{patient}_pacient"))["parts"]
        assert [p["pages"] for p in got] == [d["pages"] for d in gt]
        assert [p["type"] for p in got] == [GT_TYPE[d["type"]] for d in gt]
        assert [p["date"] for p in got] == [d["date"] for d in gt]
        assert all(p["certainty"] == "documented" for p in got)
        for p in got:  # the title is printed text, found at its evidence offsets
            ev = next(e for e in p["evidence"] if e["what"] == "title")
            page = next(x for x in pages_of(f"{patient}_pacient") if x["n"] == ev["n"])
            assert p["title_cs"].startswith(page["text"][ev["start"]:ev["end"]])


def test_case_10_pages_and_types():
    # Ground truth (mock-case-10-extra.json, top-level documents): report 1-3, lab panel on 3, report 4-5.
    got = parts.split(pages_of("10_pacient"))["parts"]
    assert [(p["pages"], p["type"]) for p in got] == [([1, 2, 3], "outpatient_report"), ([3], "lab_results"),
                                                     ([4, 5], "outpatient_report")]
    assert all(p["date"] is None for p in got)  # no labelled date anywhere: nothing is guessed from the body
    assert got[0]["certainty"] == "verify"  # joined by a repeated header only
    assert got[0]["to"]["offset"] == got[1]["from"]["offset"]


def test_unknown_and_form():
    assert parts.split(pages_of("2_pacient"))["parts"][0]["type"] == "unknown"
    p = parts.split(pages_of("17_pacient"))["parts"][0]
    assert p["type"] == "mdt_referral" and p["title_cs"] is None


def test_dates_keep_precision_and_damage_gives_verify():
    assert parts.parse_date("03/2024") == ("2024-03", "03/2024", True)
    assert parts.parse_date("6.10.2026") == ("2026-10-06", "6.10.2026", True)
    assert parts.parse_date("1112023")[0] is None
    assert parts.parse_date("13.40.1961")[0] is None
    text = "Laboratoř klinické biochemie\nVýsledky laboratorních vyšetření\nOdběr: 1112023 07:30\n" + "B LKC: 8,61 10^9/l [4 ... 10]\n" * 4
    p = parts.split([{"n": 1, "text": text}])["parts"][0]
    assert p["type"] == "lab_results" and p["date"] is None and p["date_as_written"] is None
    assert p["certainty"] == "verify" and "date_unreadable" in p["verify_reasons"]
    assert any(e["what"] == "date" for e in p["evidence"])


def test_blank_page_joins_previous_part():
    got = parts.split(pages_of("9_pacient"))["parts"]
    assert got[-1]["pages"][-1] == 4


# ---------- visits of an exported outpatient record (synthetic text) ----------

BODY = "Anamnéza: pacientka bez obtíží, bolesti neguje.\nNález: KPS 90 %, břicho klidné.\nPlán: kontrola za 3 měsíce.\n"
HEAD = "Onkologická ambulance\nPacient: Pokusná Eva, nar. 1.1.1950\nVýpis ambulantních záznamů\n"


def test_exported_record_sample_splits_into_visits():
    """S05: a Word export of four visits, read by Tesseract. Each visit is a part with its own date, also the one
    that runs over the page break; the record header above the first visit belongs to it."""
    spec = json.loads((REPO / "samples/expected/S05.json").read_text())["documents"][0]
    got = parts.split(pages_of_dir(REPO / spec["pages_dir"]))["parts"]
    assert [{k: p[k] for k in want} for p, want in zip(got, spec["parts"])] == spec["parts"]
    assert len(got) == len(spec["parts"])
    assert [p["date_kind"] for p in got] == ["exam"] * 4
    assert got[0]["from"] == {"n": 1, "offset": 0}
    # Each later visit starts at its heading, and the visit before it ends there.
    for a, b in zip(got, got[1:]):
        assert a["to"] == b["from"]
        page = (REPO / spec["pages_dir"] / f"p{b['from']['n']}.tess.txt").read_text()
        assert page[b["from"]["offset"]:].startswith("Ambulantní vyšetření ze dne")


def pages_of_dir(d) -> list[dict]:
    ns = sorted(int(re.sub(r"\D", "", p.name.split(".")[0])) for p in d.glob("p*.tess.txt"))
    return [{"n": n, "text": (d / f"p{n}.tess.txt").read_text()} for n in ns]


def test_visit_heading_at_the_top_of_a_page_starts_a_part():
    p1 = HEAD + "Ambulantní vyšetření ze dne 27.03.2025 11:34\n" + BODY
    p2 = "**Ambulantní vyšetření** ze dne 20.05.2025 9:12\n" + BODY  # a vision transcription keeps the bold
    got = parts.split([{"n": 1, "text": p1}, {"n": 2, "text": p2}])["parts"]
    assert [(p["pages"], p["date"], p["certainty"]) for p in got] == [([1], "2025-03-27", "documented"), ([2], "2025-05-20", "documented")]
    assert got[1]["from"] == {"n": 2, "offset": 0} and got[1]["title_cs"] == "Ambulantní vyšetření"


def test_visit_continues_on_a_page_that_opens_with_its_section():
    p1 = HEAD + "Ambulantní vyšetření ze dne 27.03.2025 11:34\n" + BODY
    got = parts.split([{"n": 1, "text": p1}, {"n": 2, "text": "Doporučení: Pokračovat v léčbě.\n" + BODY}])["parts"]
    assert [(p["pages"], p["certainty"]) for p in got] == [([1, 2], "documented")]
    # Another page without a header (here a histology text) joins the visit, but marked for checking.
    other = "Makroskopicky: vzorek tkáně 12 mm, šedobílý.\nMikroskopicky: adenokarcinom G2.\n"
    got = parts.split([{"n": 1, "text": p1}, {"n": 2, "text": other}])["parts"]
    assert [(p["pages"], p["certainty"], p["verify_reasons"]) for p in got] == [([1, 2], "verify", ["continuation_unclear"])]


def test_long_text_above_the_first_visit_is_a_part_of_its_own():
    intro = HEAD + "".join(f"Poznámka {k}: text záznamu.\n" for k in range(6))
    got = parts.split([{"n": 1, "text": intro + "Ambulantní vyšetření ze dne 27.03.2025 08:00\n" + BODY}])["parts"]
    assert [(p["type"], p["date"]) for p in got] == [("unknown", None), ("outpatient_report", "2025-03-27")]


@pytest.mark.parametrize("line", [
    "Ambulantní vyšetření ze dne 20.08.2026",  # a citation of an earlier visit prints no time
    "Kontrola po CT ze dne 12.3.2025 10:00",  # no known title at the line start
    "Viz ambulantní vyšetření ze dne 12.3.2025 10:00 a nález z CT.",  # a citation in the body
    "Histologické vyšetření ze dne 10.09.2026 10:00",  # a cited document of another kind
    "Ambulantní zpráva ze dne 12.09.2026",
])
def test_citations_of_earlier_documents_do_not_split(line):
    text = HEAD + "Ambulantní vyšetření ze dne 27.03.2025 11:34\n" + BODY + line + "\n" + BODY
    got = parts.split([{"n": 1, "text": text}])["parts"]
    assert [p["date"] for p in got] == ["2025-03-27"], line


@pytest.mark.parametrize("cited", ["Ambulantní vyšetření ze dne 20.08.2026", "Ambulantní vyšetření ze dne 20.08.2026 10:15"])
def test_report_citing_a_visit_stays_one_report(cited):
    report = ("Interní ambulance\nAmbulantní zpráva\nDatum vyšetření: 01.09.2026\nPředchozí kontrola:\n" + cited + "\n" + BODY)
    got = parts.split([{"n": 1, "text": report}])["parts"]
    assert [(p["title_cs"], p["date"]) for p in got] == [("Ambulantní zpráva", "2026-09-01")]
    discharge = ("Interní klinika\nPropouštěcí zpráva\nDatum propuštění: 05.09.2026\nPrůběh hospitalizace:\n" + cited
                 + "\n" + BODY)
    got = parts.split([{"n": 1, "text": discharge}])["parts"]
    assert [(p["type"], p["date"]) for p in got] == [("discharge_report", "2026-09-05")]


def test_foreign_page_opening_with_a_shared_label_is_marked():
    p1 = HEAD + "Ambulantní vyšetření ze dne 27.03.2025 11:34\n" + BODY
    other = "Nález: ložisko v pravém laloku 12 mm.\nZávěr: suspektní ložisko.\n"
    got = parts.split([{"n": 1, "text": p1}, {"n": 2, "text": other}])["parts"]
    assert got[0]["certainty"] == "verify" and "continuation_unclear" in got[0]["verify_reasons"]


def test_damaged_visit_date_is_not_repaired():
    text = (HEAD + "Ambulantní vyšetření ze dne 27.13.2025 11:34\n" + BODY
            + "Ambulantní vyšetření ze dne 2O.05.2025 09:12\n" + BODY)
    got = parts.split([{"n": 1, "text": text}])["parts"]
    assert [(p["date"], p["certainty"]) for p in got] == [(None, "verify"), (None, "verify")]
    assert all("date_unreadable" in p["verify_reasons"] for p in got)
    assert parts.parse_date("27/03/2025") == ("2025-03-27", "27/03/2025", True)
