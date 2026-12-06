"""Check a site's CLIF tables against a project's scope (from scope.py). Aggregates only, never rows.

usage: python -I check.py <scope.json> <tables_path> [timezone]  ->  JSON on stdout

Polars lazy scans: only the needed columns are read, and every query reduces to counts.
"""

import json
import sys
from pathlib import Path

import polars as pl


def scan(tables: Path, t: str):
    for name in (f"clif_{t}", t):
        for ext, fn in ((".parquet", pl.scan_parquet), (".csv", pl.scan_csv)):
            if (tables / f"{name}{ext}").exists():
                return name + ext, fn(tables / f"{name}{ext}")
    return None, None


def check_table(tables: Path, t: str, need: dict, tz: str | None):
    file, lf = scan(tables, t)
    if lf is None:
        return {"file": None, "status": "missing table"}
    schema = lf.collect_schema()
    cols = [c for c in need["columns"] if c in schema]
    dttm = [c for c in schema if c.endswith("_dttm")]  # *_date columns are dates, no zone
    stats = lf.select(
        pl.len().alias("__rows"),
        *[pl.col(c).null_count().alias(f"null:{c}") for c in cols],
        *[pl.col(c).min().alias(f"min:{c}") for c in dttm if c in cols],
        *[pl.col(c).max().alias(f"max:{c}") for c in dttm if c in cols],
    ).collect().row(0, named=True)
    rows = stats["__rows"]
    out = {
        "file": file,
        "rows": rows,
        "missing_columns": [c for c in need["columns"] if c not in schema],
        "all_null_columns": [c for c in cols if rows and stats[f"null:{c}"] == rows],
        "null_pct": {c: round(100 * stats[f"null:{c}"] / rows, 1) for c in cols if rows and stats[f"null:{c}"]},
        "timestamps": {
            c: {"tz": getattr(schema[c], "time_zone", None), "min": str(stats[f"min:{c}"])[:10],
                "max": str(stats[f"max:{c}"])[:10]}
            for c in dttm if c in cols
        },
        "categories": {},
    }
    for col, wanted in need.get("categories", {}).items():
        if col not in schema:
            continue
        # the CLIF convention projects use: case- and space-insensitive matching
        counts = dict(lf.select(pl.col(col).cast(pl.String).str.strip_chars().str.to_lowercase().alias("v"))
                      .group_by("v").len().collect().iter_rows())
        out["categories"][col] = {
            "found": {w: counts[w.lower()] for w in wanted if counts.get(w.lower())},
            "missing": [w for w in wanted if not counts.get(w.lower())],
            "site_values": sorted(str(v) for v in counts if v is not None)[:40],
        }
    if t == "hospitalization" and tz and "admission_dttm" in schema and getattr(schema["admission_dttm"], "time_zone", None):
        # Sanity check for the configured zone: admissions peak in the local afternoon/evening, not ~4 a.m.
        hours = (lf.select(pl.col("admission_dttm").dt.convert_time_zone(tz).dt.hour().alias("h"))
                 .group_by("h").len().sort("len", descending=True).collect())
        out["admission_peak_local_hour"] = hours["h"][0] if hours.height else None
    return out


def main(scope_file: str, tables_path: str, tz: str | None):
    scope = json.loads(Path(scope_file).read_text())
    tables = Path(tables_path).expanduser()
    report = {t: check_table(tables, t, need, tz) for t, need in scope["tables"].items()}
    aware = {r["timestamps"][c]["tz"] is not None for r in report.values() for c in r.get("timestamps", {})}
    blockers, warnings, gaps = [], [], []
    for t, r in report.items():
        lvl = blockers if scope["tables"][t]["required"] else warnings
        if r.get("status"):
            lvl.append(f"{t}: table not found in {tables}")
            continue
        lvl += [f"{t}.{c}: column missing" for c in r["missing_columns"]]
        lvl += [f"{t}.{c}: column is entirely null" for c in r["all_null_columns"]]
        # a category with no rows may be fine (e.g. no community hospitals): the user decides
        gaps += [f"{t}.{c}: no rows for {', '.join(v['missing'])}" for c, v in r["categories"].items() if v["missing"]]
    if aware == {True, False}:
        blockers.append("timestamps mix timezone-aware and naive columns")
    print(json.dumps({"tables_path": str(tables), "timezone": tz, "blockers": blockers, "warnings": warnings, "category_gaps": gaps,
                      "timestamps_tz_aware": sorted(aware), "tables": report}, indent=1, default=str))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None)
