# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["pymupdf==1.24.10"]
# ///
"""Write a synthetic Word document (.docx) from a text file, and the PDF the page reader makes of it.

Usage:
    uv run scripts/render_docx_sample.py samples/S05_pacient/01-ambulantni-zaznam.md

Writes `<folder>/<folder name>.docx` and `<folder>/<folder name>.pdf` next to the text file. Each line of the
text file is one Word paragraph; a line wrapped in `**` is a bold paragraph, as a hospital system prints the
heading of a visit.

Why: users upload outpatient records exported from a hospital system as Word documents. The Worker converts
them with page_reader/docx_pdf.py (text only), so the sample's PDF is made by the same function, and the page
readings (scripts/ocr_pages.py) are what the pipeline reads for a real upload of this shape.

The PDF needs a font with Czech letters: DejaVu Sans as in the container, or PAGE_READER_FONT pointing at
another one (macOS: /System/Library/Fonts/Supplemental/Arial.ttf).
"""

import io
import sys
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pipeline"))
from page_reader import docx_pdf  # noqa: E402

NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
# The smallest package Word and docx_pdf open: content types, the package relation and the body. No core
# properties, so the file carries no author or company.
CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/word/document.xml" '
    'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
RELS = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" '
    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
    'Target="word/document.xml"/></Relationships>')


def paragraph(line: str) -> str:
    bold = line.startswith("**") and line.endswith("**") and len(line) > 4
    text = escape(line[2:-2] if bold else line)
    props = "<w:rPr><w:b/></w:rPr>" if bold else ""
    return f'<w:p><w:r>{props}<w:t xml:space="preserve">{text}</w:t></w:r></w:p>'


def docx_of(lines: list[str]) -> bytes:
    body = "".join(paragraph(x) for x in lines)
    buf = io.BytesIO()
    # A fixed timestamp keeps the file byte-identical between runs.
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in (("[Content_Types].xml", CONTENT_TYPES), ("_rels/.rels", RELS),
                           ("word/document.xml", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                                                 f'<w:document {NS}><w:body>{body}</w:body></w:document>')):
            z.writestr(zipfile.ZipInfo(name, date_time=(2025, 1, 1, 0, 0, 0)), data)
    return buf.getvalue()


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    src = Path(sys.argv[1])
    lines = [x.strip() for x in src.read_text().splitlines() if x.strip()]
    stem = src.parent / src.parent.name
    data = docx_of(lines)
    stem.with_suffix(".docx").write_bytes(data)
    stem.with_suffix(".pdf").write_bytes(docx_pdf.docx_to_pdf(data))
    print(f"wrote {stem}.docx and {stem}.pdf")


if __name__ == "__main__":
    main()
