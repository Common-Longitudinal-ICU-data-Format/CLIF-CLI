"""Scope a CLIF project: which CLIF tables, columns and mCIDE category values it needs.

usage: python -I scope.py <project_dir>  ->  JSON on stdout

Sources, best first: a requirements YAML naming CLIF tables (e.g. config/clif_data_requirements.yaml),
then the README and code (quoted/backticked strings and words checked against the vendored CLIF schemas).
Static text scan only: nothing in the project is imported or run.
"""

import json
import re
import sys
from pathlib import Path

import yaml

SCHEMAS = Path(__file__).resolve().parents[1] / "skills" / "clif-icu" / "schemas"
TEXT = {".py", ".r", ".sql", ".md", ".ipynb", ".yaml", ".yml", ".json", ".qmd", ".rmd"}
SKIP_DIRS = {".git", ".venv", "venv", "node_modules", "__pycache__", "renv", "output", "clif_run"}
GENERIC = {"other", "unknown", "none", "yes", "no", "true", "false"}  # too common to imply a requirement


def load_schemas():
    out = {}
    for f in SCHEMAS.glob("*_schema.yaml"):
        s = yaml.safe_load(f.read_text())
        if not isinstance(s, dict) or "columns" not in s:
            continue
        out[s["table_name"]] = {
            c["name"]: [str(v) for v in c.get("permissible_values") or []] for c in s["columns"]
        }
    return out


def project_files(root: Path):
    for p in root.rglob("*"):
        if p.is_file() and p.suffix.lower() in TEXT and not SKIP_DIRS & set(p.relative_to(root).parts):
            if p.stat().st_size < 2_000_000:
                yield p


def requirements_file(files, schemas):
    """A YAML whose tables: block (or top level) names CLIF tables -> {table: (required, [cols])}."""
    for f in files:
        if f.suffix.lower() not in {".yaml", ".yml"}:
            continue
        try:
            y = yaml.safe_load(f.read_text())
        except Exception:
            continue
        tables = y.get("tables", y) if isinstance(y, dict) else None
        if not isinstance(tables, dict):
            continue
        found = {}
        for group, req in (("required", True), ("optional", False)):
            for t, cols in (tables.get(group) or {}).items():
                if t in schemas:
                    found[t] = (req, list(cols or []))
        if found:
            return f, found
    return None, {}


def main(root: Path):
    schemas = load_schemas()
    files = list(project_files(root))
    req_file, declared = requirements_file(files, schemas)
    text = "\n".join(f.read_text(errors="ignore") for f in files)
    words = set(re.findall(r"[A-Za-z_][A-Za-z0-9_]*", text))
    quoted = {m.strip().lower() for m in re.findall(r"[\"'`]([^\"'`\n]{1,60})[\"'`]", text)}

    if declared:
        tables = {t: {"required": r, "columns": c} for t, (r, c) in declared.items()}
    else:  # no requirements file: a table counts if the code names clif_<t> or quotes "<t>"
        tables = {
            t: {"required": True, "columns": sorted(c for c in cols if c in words)}
            for t, cols in schemas.items()
            if f"clif_{t}" in words or t in quoted
        }

    for t, need in tables.items():
        cats = {}
        for col, values in schemas[t].items():
            # with a requirements file, only its columns; otherwise any vocabulary column
            if (declared and col not in need["columns"]) or not re.search(r"_(category|type|format|group)$", col):
                continue
            hits = sorted(v for v in values if v.lower() in quoted and v.lower() not in GENERIC)
            if hits:
                cats[col] = hits
                if col not in need["columns"]:
                    need["columns"].append(col)
        need["categories"] = cats

    config = next((f for f in files if re.search(r"config.*template.*\.(json|ya?ml)$", f.name)), None)
    env = next((n for n in ("uv.lock", "pyproject.toml", "requirements.txt", "renv.lock", "environment.yml")
                if (root / n).exists()), None)
    entry = sorted(str(p.relative_to(root)) for p in files
                   if re.match(r"(run_pipeline|main|run)\.(py|r|sh)$|\d\d[_-].*\.(py|r)$", p.name, re.I))

    readme = next((root / n for n in ("README.md", "README.rst", "README.txt", "README") if (root / n).exists()), None)
    blocks = re.findall(r"```[^\n]*\n(.*?)```", readme.read_text(errors="ignore"), re.S) if readme else []
    run_cmds = list(dict.fromkeys(l.strip().removeprefix("$ ") for b in blocks for l in b.splitlines()
                                  if re.match(r"\s*(\$ )?(uv |python3? |Rscript |R CMD |bash |sh |make |quarto |pip3? )", l)))

    print(json.dumps({
        "project": str(root),
        "requirements_file": str(req_file.relative_to(root)) if req_file else None,
        "tables": tables,
        "config_template": str(config.relative_to(root)) if config else None,
        "config_keys": [k for k in json.loads(config.read_text()) if not k.startswith("_")]
                       if config and config.suffix == ".json" else None,
        "env": env,
        "entry_points": entry,
        "readme_run_commands": run_cmds[:20],
    }, indent=1))


if __name__ == "__main__":
    main(Path(sys.argv[1]).expanduser().resolve())
