"""Lab sheet parser: dated draws and test values from the text of record, checked against a second reading.

Labs never go to an LLM. The parser reads FNO-style printouts: `CODE: value unit [low ... high]`, one or
several records per line (a record may wrap onto the next line), NČLP-style codes (the national code list
for lab tests: `S_CREAE`, `B_PLT`, `PT(KIDN)_EGFRCKDE`), section headings, and sample-quality indices
(`S_IDXLIPK: NEGAT -`). Rules from docs/research/backend-steps/step-6.md, "Lab parser":

- The value, unit and reference range are kept as written in the text of record. The code is normalized
  ("B LKC" and "S AST." from Tesseract become B_LKC and S_AST) and the written form is kept with it.
- A point is "documented" only when the second reading (the PDF text layer, or Tesseract when the text of
  record is the vision model's) has the same code, value, unit and range at the same place, the value
  needed no look-alike repair (O for 0, l or I for 1), Tesseract read the value with confidence of at
  least LOW_CONF, the draw date was confirmed by both readings, and the page is not poor. Anything else is
  "unclear_ocr" ("ověřit") with the reasons, and both readings are kept where they differ.
- Units that differ only by look-alike letters and carry no digit ("umol/l" for "µmol/l") are not a
  clinical risk and do not make a point unclear (same_unit in page_index); the readings are still kept.
- The draw date comes only from "Odběr: d.m.yyyy hh:mm" on the page. Without it the date is null with the
  fixed wording for a gap; nothing is guessed from the document date or a neighbouring page.
- S_IDX* records are sample-quality indices: listed apart, never findings.
- A test whose unit or reference range changes between draws is not merged into one trend row.
- A line that looks like a lab result but does not parse is listed in `unparsed`, never dropped silently.

Outpatient records exported from a hospital system (Word documents) write labs inline instead, one panel per
line: a draw date in front, an optional panel name, then `CODE: value [unit]` items separated by ";"
(`20/05/25 KREVNÍ OBRAZ: B_HGB: 131; B_PLT: 250`, `23.06.2025 Biochemie: S_KREA: 85 µmol/l; ...`). Such a
line is read too, with these rules:

- The date in front is the draw date, of the items on its own line only (never of a sheet record printed
  later). It is kept as written (`date_as_written` on the draw); a two-digit year ("20/05/25") is read as 20yy
  and the draw says so in `year_note_cs`; a 20yy in the future gives no date and a note to check. Lines with
  the same date in one document are one draw.
- A code needs its underscore, or (where OCR read it as a space) a lab code's prefix, so "PET CT: 4 cm" in a
  dated note is not a test. A flag printed after the value ("7,2 H") is kept as the document's flag.
- No reference range is printed, so none is given: `reference_range` is null and the point lists
  "reference_range" in `not_stated`; a value without a unit has a null unit and "unit" in `not_stated`.
  Nothing is filled in from another draw or a code list, and out_of_range is not computed.
- Certainty follows the same rules as a printed sheet (second reading, confidence, readability). An item
  that does not parse ("U_BIL: negat") is skipped up to the next ";" and its line is listed in `unparsed`.
"""

import difflib
import re
from datetime import date

from .page_index import CONFUSABLE, LOW_CONF, attach_words, plain_tokens, same_unit

GAP_CS = "neuvedeno v dostupné dokumentaci"

# Our display labels; the sheets print only the code (CLAUDE.md: the code stays as given).
NAMES = {
    "B_LKC": "Leukocyty", "B_NEU": "Neutrofily (abs.)", "B_LYMFO": "Lymfocyty (abs.)", "B_HB": "Hemoglobin",
    "B_PLT": "Trombocyty", "S_GLC": "Glukóza", "S_UREA": "Urea", "S_CREAE": "Kreatinin",
    "PT(KIDN)_EGFRCKDE": "eGFR CKD-EPI", "S_NA": "Sodík", "S_K": "Draslík", "S_BIL": "Bilirubin celkový",
    "S_ALT": "ALT", "S_AST": "AST", "S_GGT": "GGT", "S_ALP": "ALP", "S_ALB": "Albumin", "S_HSCRP": "CRP",
    "S_CEA": "CEA", "S_CA199": "CA 19-9",
}

_NUM = r"[\dOolI]+(?:[.,][\dOolI]+)?"  # look-alike letters allowed here, then repaired and flagged
_CODE = (r"(?<![\w(])(?P<code>(?P<pre>[A-Z]{1,5})"
         # "(B)" or "(KIDN)"; Tesseract reads "(" as "C" ("ERCCB) MCH", "LKCCB). NEU").
         r"(?P<grp>[(C][A-Z]{1,5}\))?"
         # The underscore Tesseract drops or reads as space, dot or hyphen ("B LKC", "S. BIL", "B-HB", "S....AST").
         r"(?P<sep>[ _.\-]{1,4})"
         r"(?P<name>[A-Z][A-Z0-9]{0,11}))")
# A unit token is short ("g", "fl", "%", "1") or carries a slash, power sign or percent ("mmol/l", "10^9/l",
# "ml/s/1,73"); at most two tokens with one space ("ml/s/1,73 m2"). This keeps the unit from swallowing the
# next record or a word of prose when a colon or bracket is lost.
_UNIT_TOK = r"(?:[^\s\[\]:]{1,3}|[^\s\[\]:]*[/%^][^\s\[\]:]*)"
# Spaces, or a line break that Tesseract may double into a blank line: a record wraps at most once
# ("S URAT: 301\numol/1", "S. ALP: 1,30\n\nukat/1"), so a record never runs across a whole paragraph.
_GAP = r"(?:[ \t]+|[ \t]*\n[ \t]*(?:\n[ \t]*)?)"
_GAP0 = r"[ \t]*(?:\n[ \t]*){0,2}"
RECORD = re.compile(
    # Sample-quality indices (S_IDX*) are never results, also when they carry a number.
    _CODE.replace("(?P<name>[A-Z]", "(?P<name>(?!IDX)[A-Z]") + r"[ \t]*[:.]" + _GAP0 +
    r"(?P<b1>\*\*)?(?P<val>[<>]?" + _NUM + r")(?P<b2>\*\*)?"
    # A printed flag after the value ("5,8 H mmol/l") is the sheet's mark, not part of the unit.
    r"(?:[ \t]+(?P<flag>[HL]|\*{1,2}|!))?"
    + _GAP + r"(?P<unit>" + _UNIT_TOK + r"(?: " + _UNIT_TOK + r")?)" + _GAP0 +
    # "[2.9... 8.2]", "[135 .... 175]", "[135\n. 175)", "[O ... 5]": spacing, the dot count and the closing bracket vary in OCR.
    r"\[\s*(?P<lo>" + _NUM + r")\s*\.{1,4}\s*(?P<hi>" + _NUM + r")\s*[\])]")
INDEX = re.compile(_CODE.replace("(?P<name>[A-Z][A-Z0-9]{0,11})", "(?P<name>IDX[A-Z0-9]{1,10})")
                   + r"\s*:\s*(?P<val>[A-ZÀ-Ža-zà-ž]+|[<>]?[\d,.]+)(?:[ \t]*(?P<flag>[-+]{1,3}))?"
                   # A numeric index may print a unit and range; a unit is taken only in front of its range.
                   r"(?:(?:[ \t]+(?P<unit>" + _UNIT_TOK + r"))?[ \t]*\[[^\]\n]{0,30}[\])])?")
# Where the separator is not an underscore, the code must start like an NČLP code, so prose such as
# "PET CT: 4 cm [1 ... 2]" is not taken for a test (it is listed as unparsed instead).
CODE_PREFIXES = {"S", "B", "P", "U", "PT", "LKC", "ERC", "PLT", "KREV", "MOC", "CSF", "SA"}
# "/1" where a unit ends in l ("mmol/1"; not "ml/s/1,73 m2"), "|" for l, and the power sign read as a
# letter or digit ("10A9/l", "10\"9/|"), as in page_reader.readability's damage patterns.
UNIT_DAMAGE = re.compile(r"(?<=[A-Za-zµ9])/1(?![\d,.])|\||\d[\"A]\d")
DRAW = re.compile(r"Odběr:\s*(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?")
# Anything that looks like a draw header, also misread ("Odbér", "Odbèr", "Odbr: l.3.2026"): it ends the
# current draw even when its date cannot be read, so later results are never filed under an earlier date.
DRAW_LIKE = re.compile(r"\bOdb\w{0,2}r\b|\bOdb\w{1,3}\s*[:.;,]?\s*[\dlIO]")
# A time after the date that is not two clean digit pairs ("07:2O"): the time is unreadable, not absent.
TIME_LIKE = re.compile(r"\s+[\dOolI]{1,2}[:.][\dOolI]{2}")
DATE_UNREADABLE_CS = "Datum odběru nečitelné, ověřte v originálu."
DATE_PREVIOUS_PAGE_CS = "Datum odběru je na předchozí straně; ověřte v originálu."
REQUISITION = re.compile(r"Č\. žádanky: \S+")
# Upper-case letters of a code as OCR may read them: Tesseract's Czech model turns worn Latin capitals into
# Czech ones ("S_UREA" read as "S. ÚUŘEA" on S03's scan), so a code-like token allows them.
_UP = "A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ"
# A code as OCR may garble it: Czech capitals, and a separator that may also be a quote mark or an asterisk
# ("B „LKC", "S. ÚUŘEA"). The separator is required: a sheet prints "S UREA" or "B_HB", while a heading such as
# "ZÁVĚR:" or "ČSK:" is one word.
_SEP_LIKE = r"[ _.\-„“\"'*]"
_CODE_SEP = rf"(?<![\w(])[{_UP}]{{1,5}}(?:[(C][{_UP}]{{1,5}}\))?{_SEP_LIKE}{{1,4}}[{_UP}][{_UP}0-9]{{0,11}}"
# An NČLP code with its underscore: "S_K", "PT(KIDN)_EGFRCKDE".
# Exported outpatient records write the name in mixed case ("S_Krea").
_NCLP = r"(?<![\w(])[A-Z]{1,5}(?:\([A-Z]{1,5}\))?_[A-Z0-9][A-Za-z0-9]{0,11}"
# What makes a line look like a lab result even when no record parsed: a reference range; an ASCII code-like token
# (with or without a separator, "BMI: 24" included) or a garbled sheet code followed by a colon (or a dot OCR made
# of it) and a number; or an NČLP code with its colon whatever the value ("U_BIL: negat", a qualitative value
# RECORD does not take).
# A date after the colon is a heading with its exam date ("CT HRUDNÍKU: 2.9.2024", "PET CT: 12.3.2024"), not a value.
_NOT_DATE = r"(?!\d{1,2}\.\s?\d{1,2}\.\s?\d{2,4})"
LAB_LIKE = re.compile(r"\[\s*" + _NUM + r"\s*\.{1,4}|\.{2,4}\s*" + _NUM + r"\s*[\])]"
                      r"|(?<![\w(])[A-Z]{1,5}(?:[(C][A-Z]{1,5}\))?[ _.\-]{0,4}[A-Z][A-Z0-9]{0,11}\s*[:.]\s*"
                      + _NOT_DATE + r"[\dOlI]"
                      r"|" + _CODE_SEP + r"\s*[:.]\s*" + _NOT_DATE + r"[\dOlI]"
                      r"|" + _NCLP + r"\s*:"
                      # A mixed-case code whose underscore OCR read as a space ("S Krea: 78").
                      r"|(?<![\w(])(?:[A-Z][ .\-][A-Z][a-z][A-Za-z0-9]{0,10}|[SBPU][ .\-][a-z][A-Za-z0-9]{0,2})\s*:\s*" + _NOT_DATE
                      + r"[<>]?\s*[\dOlI]")
# A line that starts with a lab sheet's code (after bullets or stray marks) is lab-like also when its colon and
# square bracket are lost: an NČLP code and a number ("S_K 4,1", "S_CRP < 5"); a range opened with "(" and its
# dots read as one dot or a space ("(2.9. 82"), but not a date ("CT HRUDNÍKU (2. 9. 2024)"); or a number followed
# by a lab unit ("S UREA 7,9 mmol/l", "B HB 141 gl"), but not a dose per body surface ("CAPOX C1 1000 mg/m2").
# Only at the line start, so "CEA 9,6 ug/l" in a letter (stage 9's job) or "KPS 70 %" is not taken for a result;
# % is left out of the units for the same reason.
_LAB_UNIT = r"(?:[µunm]?mo[l1I|]|[µunmk]?g\s*/(?!\s*m)|[µunmk]?g[l1I|]\b|[µu]?kat|10\s*[\^*A\"]\s*\d|f[l1I]\b|pg\b|kU|IU|mU|ml/s)"
_NOT_YEAR = r"(?!(?:19|20)\d\d\b)"
LAB_LIKE_AT_START = re.compile(
    r"^[\W_]{0,4}(?:" + _NCLP + r"\s*[:.]?\s*[<>]?\s*[\dOlI]"
    r"|" + _CODE_SEP + r".{0,12}?(?:[\[(]\s*" + _NUM + r"(?:\s*\.{1,4}\s*|\s+)" + _NOT_YEAR + _NUM + r"(?!\s*\.\s*\d)"
    r"|\d(?:[.,]\d+)?\s*" + _LAB_UNIT + r"))")

# Inline lab lines of exported outpatient records. The date may carry look-alike letters ("2O/05/25"): the line is
# still read, and the draw date is marked unreadable instead of repaired.
_INLINE_DATE = r"[\dOolI]{1,2}[./][ \t]?[\dOolI]{1,2}[./][ \t]?(?:[\dOolI]{4}|[\dOolI]{2})(?![\dOolI])"
# These systems write codes in mixed case ("S_Krea", "U_pH"). Tesseract reads the underscore as a space ("S Krea");
# such a code is taken only in a lab code's shape (_inline_code_ok), so "PET CT: 4 cm", "CT plic: 12 mm" or
# "V Praze: 3" in a dated note is never a test.
_ICODE = (r"(?P<code>(?P<pre>[A-Z]{1,5})(?P<grp>\([A-Z]{1,5}\))?(?P<sep>[ _.\-]{1,2})"
          r"(?P<name>[A-Za-z][A-Za-z0-9]{0,11}))")
_ICODE_AT = re.compile(_ICODE + r"[ \t]*:")
_ICODE_LINE = re.compile(r"[ \t]*[A-Z]{1,5}(?:\([A-Z]{1,5}\))?[ _.\-]{1,2}[A-Za-z][A-Za-z0-9]{0,11}[ \t]*:")
INLINE_HEAD = re.compile(
    # A bullet or bold mark may stand before the date; the time may be written with a dot ("07.30").
    r"^[ \t*\-•]*(?P<date>" + _INLINE_DATE + r")(?:[ \t]+(?P<time>\d{1,2}[:.]\d{2}))?[ \t]+"
    # The panel name ("KREVNÍ OBRAZ", "Komentáře, výpočty") is optional and holds no digit, colon or ";". Whether a
    # lab code follows is checked on the first item (_inline_heads).
    r"(?:(?P<panel>[^\d\n:;]{2,40}?)[ \t]*:[ \t]*)?(?=[A-Z])", re.M)
_FLAG = r"(?:[HL]|\*{1,2}|!|↑|↓)(?![^\s;])"
# A unit token holds a character that is not a digit ("1 250" is a number with a thousands space, never the value 1
# in the unit "250") and does not swallow the ";" that ends the item.
_IUNIT_TOK = r"(?=[^\s;]*[^\d\s,.;])(?:[^\s\[\]:;]{1,4}|[^\s\[\]:;]*[/%^][^\s\[\]:;]*)"
# A unit alone on the next line: a slash, power sign or percent with a letter ("10^9/l", "mmol/l", not a page
# counter "1/2"), or a short unit without them that labs print.
_WUNIT = r"(?:(?=[^\s;]*[A-Za-zµ%])[^\s\[\]:;]*[/%^][^\s\[\]:;]*|fl|fL|pg|g|%|IU|kU|mU|U|s|INR|ratio)(?![^\s;])"
INLINE_ITEM = re.compile(
    # A long line wraps once anywhere in an item (the PDF made of a Word file breaks lines at the page width).
    r"[ \t]*(?:\n[ \t]*)?" + _ICODE + r"[ \t]*:[ \t]*(?:\n[ \t]*)?(?P<val>[<>]?" + _NUM + r")"
    # A printed flag after the value is the document's mark, kept as such and never taken for the unit.
    r"(?:[ \t]+(?P<flag>" + _FLAG + r"))?"
    # A unit on the same line (one or two tokens, a flag after it is a flag), or a token alone on the next line that
    # has a lab unit's shape (a wrapped unit). A line with more on it ("TK 130/80"), or a short word ("Plán", "RA"),
    # is the next paragraph, not the unit.
    r"(?:[ \t]+(?P<unit>" + _IUNIT_TOK + r"(?: (?!" + _FLAG + r")" + _IUNIT_TOK + r")?)(?:[ \t]+(?P<flag2>" + _FLAG + r"))?"
    r"|[ \t]*\n[ \t]*(?P<wunit>" + _WUNIT + r"))?"
    r"[ \t]*(?P<end>;|(?=\n)|\Z)")
INLINE_YEAR_NOTE_CS = "Rok odběru je v dokumentu dvoumístný ({yy}); čten jako {yyyy}."
INLINE_YEAR_FUTURE_CS = "Rok odběru je v dokumentu dvoumístný ({yy}) a jako 20{yy} by byl v budoucnosti; ověřte v originálu."


def _inline_code_ok(g: dict) -> bool:
    """A code with its underscore, or with a separator OCR made of it and either a prefix a lab code has and a name
    that is not a lower-case word ("S ohledem: 2" is prose; "U pH" is a code), or a one-letter prefix and a name in
    capitals ("X GFLM"; "V Praze: 3" is prose)."""
    if g["sep"].startswith("_"):
        return True
    if g["pre"] in CODE_PREFIXES:
        return g["name"][0].isupper() or len(g["name"]) <= 3
    return len(g["pre"]) == 1 and len(g["name"]) >= 2 and g["name"].isupper()


def _inline_date(raw: str) -> tuple[str | None, str | None]:
    """(ISO date, note on the date) of an inline draw date as written. No ISO date when it is not a real date or
    needed the look-alike map (O for 0), which is a misread to check, never repaired."""
    if raw.translate(CONFUSABLE) != raw:
        return None, None
    d_raw, mo_raw, y_raw = (x.strip() for x in re.split(r"[./]", raw))
    d, mo, y = int(d_raw), int(mo_raw), int(y_raw)
    note = None
    if len(y_raw) == 2:
        # Read as 20yy, said on the draw. A year that would lie in the future is not moved to 19yy (a lab result
        # from 1927 is no more likely): the date is left for the doctor to check.
        if 2000 + y > date.today().year:
            return None, INLINE_YEAR_FUTURE_CS.format(yy=y_raw)
        y += 2000
        note = INLINE_YEAR_NOTE_CS.format(yy=y_raw, yyyy=y)
    try:
        return date(y, mo, d).isoformat(), note
    except ValueError:
        return None, None


def _inline_heads(text: str) -> list[dict]:
    """The inline panel headers of a page: where each starts, its date and time as written, and its panel name. A
    dated line counts only when a lab code with its colon comes first; whether its value parses is the items' business."""
    out = []
    for h in INLINE_HEAD.finditer(text):
        first = _ICODE_AT.match(text, h.end())
        if first is None or not _inline_code_ok(first.groupdict()):
            continue
        raw, tm = h.group("date"), h.group("time")
        iso, note = _inline_date(raw)
        end = h.end("time") if tm else h.end("date")
        out.append({"at": h.start("date"), "head_end": h.end(), "raw": raw, "date": iso, "year_note": note,
                    # Zero-padded, so "7:30" sorts before "10:15" on the same day.
                    "time": f"{int(tm[:-3]):02d}:{tm[-2:]}" if tm else None,
                    "panel": (h.group("panel") or "").strip() or None, "quote": text[h.start("date"):end],
                    "start": h.start("date"), "end": end})
    return out


def _inline_items(text: str, head: dict, failed: list[int] | None = None) -> list[dict]:
    """The items of one inline panel, from its header to the item that does not end with ";". An item that does
    not parse is skipped to the next ";" on its own line, so one qualitative value ("U_BIL: negat") does not lose
    the rest of the panel; its text stays uncovered and is listed as unparsed. The skip never crosses a line: the
    next line may be another panel or prose."""
    items, pos = [], head["head_end"]
    while pos < len(text):
        m = INLINE_ITEM.match(text, pos)
        if m is None or not _inline_code_ok(m.groupdict()):
            nl = text.find("\n", pos)
            line_end = len(text) if nl < 0 else nl
            rest = text[pos:line_end]
            if not rest.strip():
                if nl >= 0 and _ICODE_LINE.match(text, nl + 1):
                    pos = nl + 1  # the panel wrapped after a ";": its next item opens the next line
                    continue
                break  # a ";" at the end of the panel's last line
            if failed is not None:
                failed.append(pos + len(rest) - len(rest.lstrip()))
            semi = text.find(";", pos, line_end)
            if semi < 0:
                break
            pos = semi + 1
            continue
        g = m.groupdict()
        unit = g["unit"] or g["wunit"]
        ends = [m.end("val")] + [m.end(k) for k in ("flag", "unit", "flag2", "wunit") if g[k]]
        items.append({**g, "unit": unit, "flag": g["flag"] or g["flag2"], "start": m.start("code"), "end": max(ends),
                      "val_start": m.start("val"), "val_end": m.end("val")})
        if g["end"] != ";":
            break
        pos = m.end()
    return items


def inline_failures(text: str) -> list[int]:
    """Offsets of inline panel items that did not parse."""
    failed: list[int] = []
    for h in _inline_heads(text):
        _inline_items(text, h, failed)
    return failed


def _number(tok: str) -> tuple[float | None, bool]:
    """The number a token stands for and whether that needed the look-alike map (O for 0, l or I for 1)."""
    if tok is None:  # an inline item prints no range
        return None, False
    raw = tok.lstrip("<>")
    fixed = raw.translate(CONFUSABLE)
    try:
        return float(fixed.replace(",", ".")), fixed != raw
    except ValueError:
        return None, fixed != raw


def _fold(s: str) -> str:
    """Grouping key for units and ranges: look-alike letters and spacing do not split a trend row."""
    return re.sub(r"\s+", "", s.translate(CONFUSABLE).lower())


def _flat(s: str) -> str:
    """Compare two quotes without Markdown bold and line wrapping, which are not reading differences."""
    return re.sub(r"\s+", " ", s.replace("**", "")).strip()


def parse_text(text: str) -> tuple[list[dict], list[dict], list[tuple[int, int]]]:
    """Records, indices and the character spans they cover, from one page's text."""
    records, indices, spans = [], [], []
    for d in _draws(text):
        if d["date"]:  # an unreadable header stays uncovered, so it is listed in unparsed
            spans.append((d["start"], d["end"]))
    for m in RECORD.finditer(text):
        g = m.groupdict()
        if not g["sep"].startswith("_") and g["pre"] not in CODE_PREFIXES:
            continue
        code = g["pre"] + (f"({g['grp'][1:-1]})" if g["grp"] else "") + "_" + g["name"]
        records.append({
            "code": code, "code_as_written": g["code"], "value": g["val"],
            # Bold on one side only is a transcription slip, so the print cannot be told: null, not False.
            "bold": True if g["b1"] and g["b2"] else None if g["b1"] or g["b2"] else False,
            "unit": g["unit"], "flag": g["flag"], "lo": g["lo"], "hi": g["hi"], "start": m.start(), "end": m.end(),
            "val_start": m.start("val"), "val_end": m.end("val"),
        })
        spans.append((m.start(), m.end()))
    for h in _inline_heads(text):
        spans.append((h["at"], h["head_end"]))  # the date and panel name are covered; an item that fails is not
        for g in _inline_items(text, h):
            code = g["pre"] + (g["grp"] or "") + "_" + g["name"]
            records.append({
                "code": code, "code_as_written": g["code"], "value": g["val"],
                "bold": None,  # the inline form prints no mark the parser reads
                "unit": g["unit"], "flag": g["flag"], "lo": None, "hi": None, "start": g["start"], "end": g["end"],
                "val_start": g["val_start"], "val_end": g["val_end"], "panel": h["panel"], "head_at": h["at"],
            })
            spans.append((g["start"], g["end"]))
    records.sort(key=lambda r: r["start"])  # in page order, so the second reading pairs by position
    for m in INDEX.finditer(text):
        g = m.groupdict()
        code = g["pre"] + (f"({g['grp'][1:-1]})" if g["grp"] else "") + "_" + g["name"]
        indices.append({"code": code, "code_as_written": g["code"], "value": g["val"], "flag": g["flag"],
                        "start": m.start(), "end": m.end()})
        spans.append((m.start(), m.end()))
    return records, indices, spans


def unparsed_lines(text: str, spans: list[tuple[int, int]]) -> list[dict]:
    """Lines that look like lab results in the parts no record covered."""
    covered = bytearray(len(text))
    for s, e in spans:
        covered[s:e] = b"\x01" * (e - s)
    out, pos = [], 0
    for line_no, line in enumerate(text.split("\n"), 1):
        rest = "".join(" " if covered[pos + k] else ch for k, ch in enumerate(line))
        if DRAW_LIKE.search(rest):
            out.append({"line_no": line_no, "start": pos, "end": pos + len(line), "reason": "draw_date_not_parsed",
                        "reason_cs": "Řádek vypadá jako datum odběru, ale nepodařilo se ho přečíst; ověřte v originálu."})
        elif LAB_LIKE.search(rest) or LAB_LIKE_AT_START.search(rest):
            out.append({"line_no": line_no, "start": pos, "end": pos + len(line),
                        "reason": "lab_like_not_parsed",
                        "reason_cs": "Řádek vypadá jako laboratorní výsledek, ale nepodařilo se ho přečíst; ověřte v originálu."})
        pos += len(line) + 1
    return out


def _pair(tor: list[dict], second: list[dict]) -> list[dict | None]:
    """For each record of the text of record, the record of the second reading at the same place."""
    out: list[dict | None] = [None] * len(tor)
    a, b = [r["code"] for r in tor], [r["code"] for r in second]
    for op, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        # A replaced block of equal length is a misread code at the same place ("S_CA190" for "S_CA199").
        if op == "equal" or (op == "replace" and i2 - i1 == j2 - j1):
            for i, j in zip(range(i1, i2), range(j1, j2)):
                out[i] = second[j]
    return out


def _draws(text: str) -> list[dict]:
    """The draw headers of a page in order, each with its date as printed after "Odběr:".

    A header whose word or date cannot be read still counts (date None, status "unreadable"); a header
    without a time has time None; a time that is there but misread sets time_unreadable."""
    draws, last_end = [], -1
    for h in DRAW_LIKE.finditer(text):
        if h.start() < last_end:
            continue
        m = DRAW.match(text, h.start())
        iso, tm, key, end, time_bad = None, None, None, h.end(), False
        if m:
            d, mo, y, hh, mm = m.groups()
            try:
                iso = date(int(y), int(mo), int(d)).isoformat()
            except ValueError:  # "31.2.2026" is a misread, not a date
                iso = None
            end = m.end()
            if iso:
                key = m.groups()
                if hh:
                    tm = f"{int(hh):02d}:{mm}"
                elif TIME_LIKE.match(text, m.end()):
                    time_bad = True
        line_end = text.find("\n", h.start())
        line_end = len(text) if line_end < 0 else line_end
        draws.append({"at": h.start(), "date": iso, "time": tm, "key": key, "time_unreadable": time_bad,
                      "status": "ok" if iso else "unreadable",
                      "quote": text[h.start():end if iso else line_end], "start": h.start(), "end": end if iso else line_end})
        last_end = end
    for h in _inline_heads(text):
        # Keyed by the date read, so the same panel date in both readings confirms the draw. A date that does not
        # read is keyed by what was written, so two readings of the same misread do not count as confirmation.
        draws.append({"at": h["at"], "date": h["date"], "time": h["time"],
                      "key": ("inline", h["date"], h["time"]) if h["date"] else None, "time_unreadable": False,
                      "status": "ok" if h["date"] else "unreadable", "quote": h["quote"], "start": h["start"],
                      "end": h["end"], "inline": True, "date_as_written": h["raw"], "year_note": h["year_note"]})
    draws.sort(key=lambda d: d["at"])
    return draws


def _draw_at(draws: list[dict], pos: int) -> dict | None:
    before = [d for d in draws if d["at"] < pos]
    return before[-1] if before else None


def _draw_of(draws: list[dict], rec: dict) -> dict | None:
    """The draw a record belongs to: an inline item to the date in front of its own line, a sheet record to the last
    "Odběr:" header before it. An inline date never dates a sheet record printed after it."""
    if "head_at" in rec:
        return next((d for d in draws if d.get("inline") and d["at"] == rec["head_at"]), None)
    return _draw_at([d for d in draws if not d.get("inline")], rec["start"])


def _similar_code(a: str, b: str) -> bool:
    """A misread of the same code ("S_CA190" for "S_CA199"), not a different test at the same place."""
    return len(a) == len(b) and a.split("_")[0] == b.split("_")[0] and difflib.SequenceMatcher(None, a, b).ratio() >= 0.8


def parse(pages: list[dict], doc_id: str | None = None, second_name: str = "text_layer") -> dict:
    """Parse the lab pages of one or more documents into the labs_series shape of mock-case-S02.json.

    Each page: {n, text (text of record), layer_text (second reading, may be empty), readability_level,
    optional words (Tesseract's words, for the value confidence), optional engine ("vision" when the text
    of record is the vision Markdown, whose bold marks the sheet's out-of-range print), optional doc_id}."""
    draws, raw_points, indices, unparsed = [], [], [], []
    had_draw: set = set()  # documents whose earlier page carried a draw header
    inline_draws: dict[tuple, dict] = {}  # (document, date, time) -> the draw its inline panels share
    for pg in pages:
        n, text = pg["n"], pg.get("text") or ""
        second_text = pg.get("layer_text") or ""
        did = pg.get("doc_id") or doc_id
        records, idx, spans = parse_text(text)
        second, _, _ = parse_text(second_text)
        paired = _pair(records, second)
        meta = None
        if pg.get("words"):
            toks = plain_tokens(text)
            meta = list(zip(toks, attach_words(toks, pg["words"])))
        # A page whose readability was not judged counts as not readable, never as readable.
        level = pg.get("readability_level")
        poor = level not in ("good", "fair")
        is_vision = pg.get("engine") == "vision"

        page_draws, second_draws = _draws(text), _draws(second_text)
        # A draw is confirmed when the second reading has the same headers in the same order; a header one
        # reading lost would otherwise file the following results under the previous date.
        same_headers = [d["key"] for d in page_draws] == [d["key"] for d in second_draws]
        for d in page_draws:
            d["confirmed"] = bool(d["date"]) and same_headers
            d["confirmed"] = d["confirmed"] and not d["time_unreadable"]
        sheet_records = [r for r in records if "head_at" not in r]
        sheet_draws = [d for d in page_draws if not d.get("inline")]
        if not page_draws or (sheet_records and (not sheet_draws or sheet_records[0]["start"] < sheet_draws[0]["at"])):
            # Results before any header on this page: their date is not on the page and is not guessed. When an
            # earlier page of the same document had a header, this is a continuation page, which is not a gap.
            page_draws.insert(0, {"at": -1, "date": None, "time": None, "key": None, "quote": None, "confirmed": False,
                                  "time_unreadable": False, "status": "previous_page" if did in had_draw else "missing"})
        # Only a sheet's "Odběr:" header dates results on the next page; an inline date covers its own line.
        if any(d["status"] != "missing" and d["at"] >= 0 and not d.get("inline") for d in page_draws):
            had_draw.add(did)
        for d in page_draws:
            # Inline panels of one date (blood count, biochemistry) are one draw, also across pages of a document.
            shared = (did, d["date"], d["time"]) if d.get("inline") and d["date"] else None
            if shared in inline_draws:
                d["record"] = inline_draws[shared]
                continue
            draw = {
                # Date only when the time is not printed: never a made-up time, never "... None".
                "datetime": (f"{d['date']} {d['time']}" if d["time"] else d["date"]) if d["date"] else None,
                "date": d["date"], "time": d["time"],
                "source": ({"doc_id": did, "page": n, "quote": d["quote"], "start": d["start"], "end": d["end"]}
                           if d["quote"] else None),
                "certainty": (None if d["status"] == "missing" else "unclear_ocr" if not d["date"]
                              else "documented" if d["confirmed"] else "unclear_ocr"),
            }
            req = REQUISITION.search(text)
            draw["requisition_quote"] = req.group(0) if req else None
            if d["status"] == "missing":
                draw["date_note_cs"] = f"Datum odběru {GAP_CS}."
            elif d["status"] == "unreadable":
                draw["date_note_cs"] = d.get("year_note") or DATE_UNREADABLE_CS
            elif d["status"] == "previous_page":
                draw["date_note_cs"] = DATE_PREVIOUS_PAGE_CS
            elif d["time_unreadable"]:
                draw["date_note_cs"] = "Čas odběru nečitelný, ověřte v originálu."
            if d.get("inline"):
                draw["date_as_written"] = d["date_as_written"]
                if d["year_note"] and d["date"]:
                    draw["year_note_cs"] = d["year_note"]
            if shared:
                inline_draws[shared] = draw
            d["record"] = draw
            draws.append(draw)

        for r, other in zip(records, paired):
            d = _draw_of(page_draws, r)
            reasons = []
            num, fixed_v = _number(r["value"])
            lo, fixed_lo = _number(r["lo"])
            hi, fixed_hi = _number(r["hi"])
            if fixed_v or fixed_lo or fixed_hi:
                reasons.append("confusable")
            if other is None:
                reasons.append("no_second_reading")
            else:
                if other["code"] != r["code"]:
                    reasons.append("code_differs")
                if other["value"] != r["value"]:
                    reasons.append("value_differs")
                if other["unit"] != r["unit"] and not (r["unit"] and other["unit"] and same_unit(r["unit"], other["unit"])):
                    reasons.append("unit_differs")
                if (other["lo"], other["hi"]) != (r["lo"], r["hi"]):
                    reasons.append("range_differs")
            # Both readings can share a misread ("g/1", "10A9/1" in FNO's layer and in Tesseract alike).
            if UNIT_DAMAGE.search(r["unit"] or ""):
                reasons.append("unit_damaged")
            if meta is None and not is_vision:
                reasons.append("conf_unknown")  # Tesseract's text sent without its words: the confidence rule cannot run
            if meta is not None:
                confs = [w["c"] for (t, w) in meta if w and t[1] < r["val_end"] and t[2] > r["val_start"]]
                if not confs:
                    reasons.append("conf_unknown")
                elif min(confs) < LOW_CONF:
                    reasons.append("low_conf")
            # A missing date shows as a gap on the draw; a date read once but not confirmed may be a wrong date.
            # The paired record must also sit under the same header in the second reading.
            d2 = _draw_of(second_draws, other) if other is not None else None
            if d["status"] == "unreadable":
                reasons.append("draw_date_unreadable")
            elif d["status"] == "previous_page":
                reasons.append("draw_on_previous_page")
            elif d["time_unreadable"]:
                reasons.append("draw_time_unreadable")
            elif d["date"] and not (d["confirmed"] and d2 is not None and d2["key"] == d["key"]):
                reasons.append("draw_date_unconfirmed")
            elif not d["date"] and d2 is not None:
                reasons.append("draw_date_differs")  # the second reading has a draw header the text of record lost
            if level is None:
                reasons.append("readability_unknown")
            elif poor:
                reasons.append("page_poor")
            out = None
            if num is not None and lo is not None and hi is not None and not r["value"].startswith(("<", ">")):
                out = "high" if num > hi else "low" if num < lo else None
            quote = text[r["start"]:r["end"]]
            point = {
                "value": r["value"], "unit": r["unit"],
                "reference_range": f"{r['lo']} ... {r['hi']}" if r["lo"] is not None else None,
                "out_of_range": out,
                # Bold is visible only in the vision Markdown; Tesseract's text cannot tell, so null, not False.
                "flagged_in_document": True if r["flag"] else r["bold"] if is_vision else None,
                "flag_as_written": r["flag"],
                "date": d["record"]["date"], "time": d["record"]["time"],
                "certainty": "unclear_ocr" if reasons else "documented", "verify_reasons": reasons,
                "code_as_written": r["code_as_written"],
                "source": {"doc_id": did, "page": n, "quote": quote, "start": r["start"], "end": r["end"]},
            }
            if "panel" in r:
                # What the inline line does not print is said, so the view shows a gap and not an empty field.
                point["panel_as_written"] = r["panel"]
                point["not_stated"] = [f for f, v in (("unit", r["unit"]), ("reference_range", r["lo"])) if v is None]
            if other is not None and _flat(other_quote := second_text[other["start"]:other["end"]]) != _flat(quote):
                point["readings"] = {"text_of_record": quote, second_name: other_quote}
            # Grouping into trend rows follows the second reading where there is one, so a unit misread in one
            # draw ("10\"9/|" against "10^9/l") does not split the row; the point stays unclear and as written.
            ref = other if other is not None else r
            code = r["code"]
            if (other is not None and other["code"] != r["code"] and other["code"] in NAMES and r["code"] not in NAMES
                    and _similar_code(r["code"], other["code"])):
                code = other["code"]  # a misread code ("S_CA190") is filed under the code the other reading has
            raw_points.append({"code": code, "unit_key": _fold(ref["unit"] or ""),
                               "range_key": (_fold(ref["lo"] or ""), _fold(ref["hi"] or "")),
                               "lo": lo, "hi": hi, "num": num, "draw": d["record"], "point": point})
        for i in idx:
            indices.append({"code": i["code"], "code_as_written": i["code_as_written"], "value": i["value"], "flag": i["flag"],
                            "kind": "sample_quality_index",
                            "source": {"doc_id": did, "page": n, "quote": text[i["start"]:i["end"]], "start": i["start"], "end": i["end"]}})
        page_unparsed = unparsed_lines(text, spans)
        # An inline item that did not parse ("U_BIL: negat") need not look like a number, so the lab-like rules may
        # miss its line; the panel itself says it is a result, so its line is listed.
        listed = {u["line_no"] for u in page_unparsed}
        for pos in inline_failures(text):
            line_no = text.count("\n", 0, pos) + 1
            if line_no not in listed:
                listed.add(line_no)
                ls = text.rfind("\n", 0, pos) + 1
                le = text.find("\n", pos)
                page_unparsed.append({"line_no": line_no, "start": ls, "end": len(text) if le < 0 else le,
                                      "reason": "lab_like_not_parsed",
                                      "reason_cs": "Řádek vypadá jako laboratorní výsledek, ale nepodařilo se ho "
                                                   "přečíst; ověřte v originálu."})
        unparsed += [{"n": n, "doc_id": did, **u} for u in sorted(page_unparsed, key=lambda u: u["line_no"])]
        # A result only the second reading has may be one the text of record lost ("S_K: 6,9" Tesseract
        # dropped); it is listed with the other reading's quote, so it never vanishes.
        taken = {id(o) for o in paired if o is not None}
        for o in second:
            if id(o) not in taken:
                unparsed.append({"n": n, "doc_id": did, "line_no": second_text.count("\n", 0, o["start"]) + 1,
                                 "start": o["start"], "end": o["end"], "in": second_name, "code": o["code"],
                                 "quote": second_text[o["start"]:o["end"]], "reason": "only_second_reading",
                                 "reason_cs": "Výsledek je jen ve druhém čtení (textová vrstva PDF), v textu záznamu "
                                              "chybí; ověřte v originálu."})

    # Chronological order; draws without a date keep their input order after the dated ones. An undated draw
    # with no results (a page that is not a lab sheet) is not a draw at all.
    with_points = {id(p["draw"]) for p in raw_points}
    draws = [d for d in draws if d["date"] or id(d) in with_points]
    draws = [d for _, d in sorted(enumerate(draws), key=lambda kd: (kd[1]["datetime"] is None, kd[1]["datetime"] or "", kd[0]))]
    slot = {id(d): k for k, d in enumerate(draws)}

    rows: dict[tuple, dict] = {}
    for p in raw_points:
        key = (p["code"], p["unit_key"], p["range_key"])
        k = slot[id(p["draw"])]
        dup = 0
        while (key + (dup,)) in rows and rows[key + (dup,)]["points"][k] is not None:
            dup += 1  # two values of one test in one draw cannot share a trend row
        row = rows.setdefault(key + (dup,), {
            "code": p["code"], "name_cs": NAMES.get(p["code"]), "unit": p["point"]["unit"],
            "reference_range": p["point"]["reference_range"], "reference_low": p["lo"], "reference_high": p["hi"],
            "values": [None] * len(draws), "points": [None] * len(draws),
        })
        # "<0,5" is a detection limit, not a measurement, so a chart must not plot it as 0.5.
        row["values"][k] = None if p["point"]["value"].startswith(("<", ">")) else p["num"]
        row["points"][k] = p["point"]
    tests = list(rows.values())
    per_code: dict[str, int] = {}
    for t in tests:
        per_code[t["code"]] = per_code.get(t["code"], 0) + 1
    for t in tests:
        if per_code[t["code"]] > 1:
            t["note_cs"] = ("Jednotka nebo referenční rozmezí se mezi odběry liší, případně jsou v jednom odběru dvě "
                            "hodnoty; řádky nejsou sloučeny do jednoho trendu.")
    points = [p for t in tests for p in t["points"] if p]
    return {
        "name_note": "name_cs is our display label; the sheets print only the code.",
        "draws": draws, "tests": tests, "indices": indices, "unparsed": unparsed,
        "counts": {"draws": len(draws), "tests": len(tests), "points": len(points),
                   "documented": sum(p["certainty"] == "documented" for p in points),
                   "unclear_ocr": sum(p["certainty"] == "unclear_ocr" for p in points),
                   "indices": len(indices), "unparsed": len(unparsed),
                   "only_second_reading": sum(u["reason"] == "only_second_reading" for u in unparsed)},
    }
