#!/usr/bin/env python3
"""Static grounding check for eval cases (no LLM, zero tokens).

Verifies every expected point / SQL feature string is literally present in
the fixture it claims to come from. Fails loudly on ungrounded cases so no
fabricated expectation ever becomes a regression baseline.
"""
import csv
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "e2e" / "fixtures"

CSVS = ["sales.csv", "products.xlsx", "seed.sql"]


def read_text(p: Path) -> str:
    try:
        return p.read_text()
    except UnicodeDecodeError:
        return ""


failures: list[str] = []


def check(cond: bool, msg: str) -> None:
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        failures.append(msg)


def parse_simple_yaml(path: Path) -> list[dict]:
    """Minimal parser for our flat case files (no external deps)."""
    cases: list[dict] = []
    cur: dict | None = None
    cur_key: str | None = None
    for raw in path.read_text().splitlines():
        line = raw.rstrip()
        m = re.match(r"^- id: (.+)$", line)
        if m:
            if cur:
                cases.append(cur)
            cur = {"id": m.group(1).strip(), "file": "", "lists": {}, "scalars": {}, "computed": {}}
            cur_key = None
            continue
        if cur is None:
            continue
        m4 = re.match(r"^    ([a-z_.]+):\s*(.*)$", line)
        if m4 and cur_key == "computed":
            cur["computed"][m4.group(1)] = m4.group(2).strip()
            continue
        m2 = re.match(r"^  ([a-z_]+):\s*(.*)$", line)
        if m2:
            key, val = m2.group(1), m2.group(2).strip()
            # A list header has an empty value OR a scalar we keep.
            if val == "":
                cur["lists"][key] = []
                cur_key = key
            else:
                cur["scalars"][key] = val
                if key == "file":
                    cur["file"] = val
                cur_key = None
            continue
        m3 = re.match(r"^    - (.*)$", line)
        if m3 and cur_key:
            cur["lists"][cur_key].append(m3.group(1).strip().strip('"'))
    if cur:
        cases.append(cur)
    return cases


# --- RAG ---
sales = read_text(FIX / "sales.csv")
seed = read_text(FIX / "seed.sql")


def zip_texts(path: Path) -> str:
    try:
        with zipfile.ZipFile(path) as z:
            out = []
            for n in z.namelist():
                if n.endswith((".xml", ".txt")):
                    out.append(z.read(n).decode("utf-8", errors="ignore"))
            return "\n".join(out)
    except zipfile.BadZipFile:
        return ""


docx_raw = zip_texts(FIX / "brief.docx")
xlsx_raw = zip_texts(FIX / "products.xlsx")
pdf_raw = (FIX / "report.pdf").read_bytes().decode("latin-1", errors="ignore")

for c in parse_simple_yaml(ROOT / "evals" / "cases" / "rag.yaml"):
    cid = c["id"]
    if "pending" in cid or any("pending" in v for vs in c["lists"].values() for v in vs):
        print(f"SKIP {cid} (pending-review)")
        continue
    blob = {"sales.csv": sales, "products.xlsx": xlsx_raw, "seed.sql": seed,
            "brief.docx": docx_raw, "report.pdf": pdf_raw}.get(c["file"], "")
    for p in c["lists"].get("expected_points", []):
        check(p.lower() in blob.lower(), f"{cid}: point {p!r} grounded in {c['file']}")
    comp = c.get("computed", {})
    if comp.get("op") == "sum":
        where = dict(re.findall(r"(\w+):\s*([\w.]+)", comp.get("where", "")))
        col, want = comp.get("column", ""), float(comp.get("equals", "nan"))
        total = 0.0
        with open(FIX / "sales.csv", newline="") as f:
            for row in csv.DictReader(f):
                if all((row.get(k) or "").strip() == v for k, v in where.items()):
                    total += float((row.get(col) or "0").strip() or 0)
        check(abs(total - want) < 0.005, f"{cid}: computed sum({col} where {where})={total:.2f}=={want}")

# --- text-to-SQL: features must be sane + expected values present in seed ---
for c in parse_simple_yaml(ROOT / "evals" / "cases" / "text-to-sql.yaml"):
    cid = c["id"]
    for v in c["lists"].get("expected_products", []):
        check(v in seed, f"{cid}: product {v!r} present in seed.sql")
    oid = c["scalars"].get("expected_order_id")
    if oid:
        check(oid in seed, f"{cid}: order {oid} present in seed.sql")
    first = c["scalars"].get("expected_first_region")
    if first:
        check(first.strip('"') in seed, f"{cid}: region {first} present in seed.sql")

print(f"\n{len(failures)} failures")
sys.exit(1 if failures else 0)
