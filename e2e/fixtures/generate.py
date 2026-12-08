#!/usr/bin/env python3
"""Generate deterministic E2E fixtures (fake data only, no business content).

Outputs (all small, committed):
  sales.csv   8-row sales table for upload/parse + RAG eval
  products.xlsx  same rows in .xlsx (openpyxl)
  brief.docx  2-paragraph memo (hand-built OOXML via stdlib zipfile)
  report.pdf  1-page text PDF (hand-built, offsets computed)
  chart.png   16x16 RGB PNG (stdlib zlib+struct)
  seed.sql    read-only test-DB seed (fake org/project/rows)

Re-run: python3 e2e/fixtures/generate.py  (overwrites, byte-stable intent;
xlsx/docx embed no timestamps)
"""
import csv
import struct
import zipfile
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent

ROWS = [
    ("order_id", "region", "product", "amount", "ordered_on"),
    ("1001", "north", "widget", "120.50", "2026-01-04"),
    ("1002", "south", "gadget", " 89.99", "2026-01-05"),
    ("1003", "north", "widget", " 45.00", "2026-01-06"),
    ("1004", "east", "sprocket", "210.00", "2026-01-07"),
    ("1005", "west", "gadget", " 15.75", "2026-01-08"),
    ("1006", "south", "widget", " 55.50", "2026-01-09"),
    ("1007", "east", "gadget", " 75.25", "2026-01-10"),
    ("1008", "north", "widget", " 99.95", "2026-01-11"),
]

PARAGRAPHS = [
    "Chainlake fixture memo. North region widget sales total 265.45 across three orders.",
    "Action item: confirm the sprocket return for order 1004 before Friday.",
]


def write_csv() -> None:
    with open(HERE / "sales.csv", "w", newline="") as f:
        csv.writer(f).writerows(ROWS)


def write_xlsx() -> None:
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    for row in ROWS:
        ws.append(list(row))
    # No metadata timestamps: keep default (openpyxl stamps created/modified;
    # byte-stability is best-effort, content is what matters).
    wb.save(HERE / "products.xlsx")


DOCX_CONTENT_TYPES = """<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"""
DOCX_RELS = """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"""


def write_docx() -> None:
    paras = "".join(
        f'<w:p><w:r><w:t xml:space="preserve">{p}</w:t></w:r></w:p>' for p in PARAGRAPHS
    )
    doc = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{paras}</w:body></w:document>"
    )
    with zipfile.ZipFile(HERE / "brief.docx", "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", DOCX_CONTENT_TYPES)
        z.writestr("_rels/.rels", DOCX_RELS)
        z.writestr("word/document.xml", doc)


def write_pdf() -> None:
    text = "Chainlake fixture report. Total widget sales: 265.45. See sales.csv."
    stream = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode("latin-1")
    objs = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        "/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        f"<< /Length {len(stream)} >>\nstream\n".encode("latin-1") + stream + b"\nendstream",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, body in enumerate(objs, start=1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode("latin-1")
        out += body if isinstance(body, bytes) else body.encode("latin-1")
        out += b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("latin-1")
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode("latin-1")
    out += (
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\n"
        f"startxref\n{xref}\n%%EOF\n"
    ).encode("latin-1")
    (HERE / "report.pdf").write_bytes(bytes(out))


def png_chunk(ctype: bytes, data: bytes) -> bytes:
    c = struct.pack(">I", len(data)) + ctype + data
    return c + struct.pack(">I", zlib.crc32(ctype + data) & 0xFFFFFFFF)


def write_png() -> None:
    w = h = 16
    raw = b"".join(
        b"\x00" + bytes(c for x in range(w) for c in ((x * 16) % 256, (y * 16) % 256, 128))
        for y in range(h)
    )
    png = (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + png_chunk(b"IDAT", zlib.compress(raw))
        + png_chunk(b"IEND", b"")
    )
    (HERE / "chart.png").write_bytes(png)


SEED_SQL = """-- Chainlake E2E read-only test-DB seed (fake data only).
-- Apply to an EMPTY scratch database; never to production/staging.
CREATE TABLE IF NOT EXISTS e2e_orders (
  order_id   INTEGER PRIMARY KEY,
  region     TEXT NOT NULL,
  product    TEXT NOT NULL,
  amount     NUMERIC(10,2) NOT NULL,
  ordered_on DATE NOT NULL
);
INSERT INTO e2e_orders (order_id, region, product, amount, ordered_on) VALUES
  (1001, 'north', 'widget',   120.50, '2026-01-04'),
  (1002, 'south', 'gadget',    89.99, '2026-01-05'),
  (1003, 'north', 'widget',    45.00, '2026-01-06'),
  (1004, 'east',  'sprocket', 210.00, '2026-01-07'),
  (1005, 'west',  'gadget',    15.75, '2026-01-08'),
  (1006, 'south', 'widget',    55.50, '2026-01-09'),
  (1007, 'east',  'gadget',    75.25, '2026-01-10'),
  (1008, 'north', 'widget',    99.95, '2026-01-11')
ON CONFLICT (order_id) DO NOTHING;
-- Suggested read-only grant: REVOKE ALL ON e2e_orders FROM e2e_reader;
-- GRANT SELECT ON e2e_orders TO e2e_reader;
"""


def write_seed() -> None:
    (HERE / "seed.sql").write_text(SEED_SQL)


if __name__ == "__main__":
    write_csv()
    write_xlsx()
    write_docx()
    write_pdf()
    write_png()
    write_seed()
    print("fixtures written to", HERE)
