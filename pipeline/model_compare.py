"""Compare the facts several models extracted from the same stored documents (api/scripts/model-compare.ts).

    cd pipeline && .venv/bin/python model_compare.py luna opus neon [--unmatched]

Reads api/.cache/compare-out/<label>/<case>/<document>.json. Per label: facts, how many are marked "verify", seconds
and cost. A fact of one label is matched to a fact of another when both have the same kind, the same date (or both
none) and share enough words of their value and quote. --unmatched lists, per document, the facts only some labels
found, for a person to judge against the document: an unmatched fact is a candidate miss of the other labels, or
noise of its own. Prints quotes of synthetic documents only; the output is not for git.
"""

import json
import re
import sys
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "api/.cache/compare-out"
WORD = re.compile(r"[\wáčďéěíňóřšťúůýž]{3,}", re.IGNORECASE)


def words(fact: dict, sources: dict) -> set[str]:
    """The fact's words: its value's text fields and its quotes, lowercased."""
    text = " ".join(
        str(v)
        for v in (fact.get("value") or {}).values()
        if isinstance(v, (str, int, float))
    )
    text += " " + " ".join(sources.get(s, "") for s in fact.get("sources", []))
    return {w.lower() for w in WORD.findall(text)}


def label_of(fact: dict) -> str:
    """One short line: kind, date as written, the value's main text."""
    v = fact.get("value") or {}
    main = next(
        (
            v[k]
            for k in (
                "text",
                "finding_text",
                "result_text",
                "name",
                "test",
                "agent",
                "procedure",
            )
            if isinstance(v.get(k), str) and v.get(k)
        ),
        None,
    )
    main = main or json.dumps(v, ensure_ascii=False)
    date = (fact.get("date") or {}).get("as_written") or "-"
    flag = " [verify]" if fact.get("certainty") == "verify" else ""
    neg = " [negated]" if fact.get("negated") else ""
    return f"{fact['kind']} {date}: {main[:110]}{neg}{flag}"


def load(label: str) -> dict[str, dict]:
    docs = {}
    for f in sorted((OUT / label).glob("*/*.json")):
        d = json.loads(f.read_text())
        src = {s["id"]: s.get("quote") or "" for s in d["sources"]}
        for x in d["facts"]:
            x["_w"] = words(x, src)
        docs[f"{f.parent.name}/{f.stem}"] = d
    return docs


def matches(a: dict, b: dict) -> bool:
    if a["kind"] != b["kind"]:
        return False
    if (a.get("date") or {}).get("sort") != (b.get("date") or {}).get("sort"):
        return False
    if not a["_w"] or not b["_w"]:
        return True
    return len(a["_w"] & b["_w"]) / min(len(a["_w"]), len(b["_w"])) >= 0.5


def main() -> None:
    labels = [a for a in sys.argv[1:] if not a.startswith("--")]
    data = {lab: load(lab) for lab in labels}
    docs = sorted(set.intersection(*(set(d) for d in data.values())))
    print(f"{len(docs)} documents present for every label\n")
    print(
        f"{'label':<12}{'facts':>7}{'verify':>8}{'quarant.':>9}{'dropped':>8}{'max s':>7}{'sum s':>7}{'cost $':>8}{'failed':>8}"
    )
    for lab in labels:
        ds = [data[lab][k] for k in docs]
        facts = sum(len(d["facts"]) for d in ds)
        verify = sum(d["report"]["verify"] for d in ds)
        quar = sum(d["report"]["quarantined"] for d in ds)
        dropped = sum(sum(d["report"]["dropped"].values()) for d in ds)
        secs = [t["seconds"] or 0 for d in ds for t in d["timing"]]
        cost = sum(t["cost"] or 0 for d in ds for t in d["timing"])
        failed = sum(
            1
            for d in ds
            for t in d["timing"]
            if t["outcome"] not in ("ok", "cached", "stored")
        )
        print(
            f"{lab:<12}{facts:>7}{verify:>8}{quar:>9}{dropped:>8}{max(secs, default=0):>7.0f}{sum(secs):>7.0f}{cost:>8.2f}{failed:>8}"
        )

    print("\nper document: facts per label, and facts no other label matched")
    for k in docs:
        row = []
        for lab in labels:
            others = [x for o in labels if o != lab for x in data[o][k]["facts"]]
            alone = [
                x
                for x in data[lab][k]["facts"]
                if not any(matches(x, y) for y in others)
            ]
            row.append(f"{lab} {len(data[lab][k]['facts'])} ({len(alone)} alone)")
        print(f"  {k:<36} " + " | ".join(row))

    if "--unmatched" in sys.argv:
        for k in docs:
            print(f"\n== {k}")
            for lab in labels:
                for x in data[lab][k]["facts"]:
                    found_by = [
                        o
                        for o in labels
                        if o != lab and any(matches(x, y) for y in data[o][k]["facts"])
                    ]
                    if len(found_by) < len(labels) - 1:
                        print(
                            f"  {lab:<6} also {','.join(found_by) or '-':<12} {label_of(x)}"
                        )


if __name__ == "__main__":
    main()
