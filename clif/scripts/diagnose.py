"""Diagnose a failed /run step and write an incident report the site can share with the project owner.

usage: python -I diagnose.py <run_dir> <step_log> <project> [config_json]  ->  JSON on stdout, <run_dir>/incident.md
       python -I diagnose.py --test

Reads what is already on disk (the step log, scope.json and check.json from the run, the project's config files);
nothing is re-run and no patient rows are read. Classes: environment, data (site data or config), code, unknown.
"""

import difflib
import hashlib
import json
import platform
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ENV = re.compile(r"ModuleNotFoundError|ImportError|No module named|command not found|No solution found|Failed to build|"
                 r"requires-python|Library not loaded|MemoryError|Killed|No space left|OutOfMemory|Permission denied")
WARN = re.compile(r"(Deprecation|Future|User|Runtime)Warning")
ERRLINE = re.compile(r"FAILED|Error\b|error:|No .{1,80} found|has no rows|not found|missing", re.I)
ZERO = re.compile(r"(?<![\d.,])0 (unique |distinct )?(patients|hospitali[sz]ations|rows|decedents|encounters|subjects)\b"
                  r"|:\s*0\s*$|\b0 rows\b", re.I)
FRAME = re.compile(r'File "([^"]+)", line (\d+)')
ANSI = re.compile(r"\x1b\[[0-9;]*m")
# HIPAA Safe Harbor identifiers that can appear in logs, code or config. Everything written to incident.md passes through these.
PHI = [
    (re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.]+\b"), "[EMAIL]"),
    (re.compile(r"\b\d{3}-\d{2}-\d{4}\b"), "[SSN]"),
    (re.compile(r"\(?\b\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b"), "[PHONE]"),
    # dates finer than the year (the run folder's own timestamp is not patient data)
    (re.compile(r"(?<!clif_run/)\b(\d{4})-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[+-]\d{2}:?\d{2}|Z)?)?"), r"\1-**-**"),
    # identifier columns given a value: hospitalization_id=123, "patient_id": "A12"
    (re.compile(r"""(\w*(?:_id|mrn|_name)['"]?\s*[=:]\s*)['"]?(?=[\w-]*\d)[\w-]+['"]?""", re.I), r"\1[REDACTED]"),
    # ponytail: 7+ digit numbers are treated as IDs (MRNs, encounter ids), so an unformatted count of 1,000,000+ is masked too
    (re.compile(r"(?<![\w.])\d{7,}(?![\w.])"), "[ID]"),
]
TABLE_ROW = re.compile(r"[│┆]")  # rows of a printed polars/pandas frame carry patient values


def scrub(text: str) -> str:
    for rx, sub in PHI:
        text = rx.sub(sub, text)
    return text


def years_in_config(project: Path):
    """Config keys that name a year (study windows) -> {key: year}."""
    out = {}
    for f in list(project.glob("config/*.y*ml")) + list(project.glob("config/*.json")):
        for k, v in re.findall(r"""["']?(\w*year\w*)["']?\s*[:=]\s*["']?((?:19|20|21)\d\d)\b""", f.read_text(errors="ignore")):
            out[f"{f.relative_to(project)}:{k}"] = int(v)
    return out


def data_years(check: dict):
    ys = [int(ts[m][:4]) for r in check.get("tables", {}).values() for ts in r.get("timestamps", {}).values()
          for m in ("min", "max") if str(ts.get(m, ""))[:4].isdigit()]
    return (min(ys), max(ys)) if ys else None


def packages(project: Path, names):
    found = {}
    for d in project.glob(".venv/lib/python*/site-packages/*.dist-info"):
        name, _, ver = d.name[: -len(".dist-info")].partition("-")
        if name.lower().replace("_", "-") in names:
            found[name] = ver
    return found


def diagnose(log_text: str, project: Path, check: dict, scope: dict, config_years: dict):
    lines = [ANSI.sub("", l) for l in log_text.splitlines()]
    warnings = sorted({l.strip()[:160] for l in lines if WARN.search(l)})
    body = [l for l in lines if not WARN.search(l)]
    tb = max((i for i, l in enumerate(body) if l.startswith("Traceback")), default=None)
    if tb is not None:
        block = body[tb:]
        exc = next((l.strip() for l in reversed(block) if re.match(r"\s*[\w.]+(Error|Exception|Exit)\b", l)), block[-1].strip())
        frames = [(f, int(n)) for f, n in FRAME.findall("\n".join(block))]
        in_proj = [(f, n) for f, n in frames if str(project) in f and "/.venv/" not in f]
        where = f"{Path(in_proj[-1][0]).relative_to(project)}:{in_proj[-1][1]}" if in_proj else None
        error = exc
    else:
        where = None
        error = next((l.strip() for l in reversed(body) if ERRLINE.search(l) and l.strip()), (body or [""])[-1].strip())
    # The last "FAILED" banner says where it stopped; the line before it usually says why.
    if re.search(r"\bFAILED\b", error) and tb is None:
        i = max(i for i, l in enumerate(body) if l.strip() == error)
        cause = next((l.strip() for l in reversed(body[:i]) if l.strip()), error)
        error = cause
    first_zero = next((l.strip() for l in body if ZERO.search(l)), None)

    text = "\n".join(body)
    evidence, cls, fix, fixes = [], None, None, []

    # Data references: table.column or clif_<table> named in the error, checked against check.json.
    tables = check.get("tables", {})
    for t, c in set(re.findall(r"\b(?:clif_)?([a-z_]+)\.([a-z_]+)\b", error)):
        r = tables.get(t)
        if not r or not r.get("file"):
            continue
        if c in r.get("missing_columns", []):
            evidence.append(f"{t}.{c} is missing from your table")
        elif c in r.get("all_null_columns", []):
            evidence.append(f"{t}.{c} is entirely null in your table")
        elif c in r.get("categories", {}):
            evidence.append(f"{t}.{c} values at this site: {', '.join(r['categories'][c]['site_values'][:12])}")
    near = []
    for q in re.findall(r"""['"]([^'"\n]{2,40})['"]""", error):
        pool = {v for r in tables.values() for cat in r.get("categories", {}).values() for v in cat.get("site_values", [])}
        pool |= {c for need in scope.get("tables", {}).values() for c in need.get("columns", [])}
        m = difflib.get_close_matches(q.lower(), sorted(pool), n=1, cutoff=0.75)
        if m and m[0] != q.lower():
            near.append(f'"{q}" in the error is close to "{m[0]}" in your data')
            fixes.append(f'Use the site value "{m[0]}" where the project expects "{q}"')
    evidence += near

    # Study window vs the data's dates (date-shifted data, wrong window).
    span = data_years(check)
    if span and config_years:
        lo, hi = min(config_years.values()), max(config_years.values())
        if hi < span[0] or lo > span[1]:
            evidence.append(f"study window {lo}-{hi} ({', '.join(config_years)}) does not overlap your data's dates "
                            f"{span[0]}-{span[1]} (date-shifted or out-of-window data)")
            fixes.append(f"Set {', '.join(k.split(':')[1] for k in config_years)} in {next(iter(config_years)).split(':')[0]} "
                         f"to {span[0]}-{span[1]} (only if the data is date-shifted, e.g. a test set)")

    if ENV.search(text):
        cls, fix = "environment", "Fix here: install or upgrade what is missing, or free memory/disk, then rerun."
        error = next((l.strip() for l in reversed(body) if ENV.search(l)), error)
    elif evidence or re.search(r"config/\S+\.(ya?ml|json)", error) or (first_zero and tb is None):
        cls = "data"
        fix = ("Fix here: the site's data or config differs from what the project expects but matches its intent; "
               "change the setting/value named below and rerun.") if (near or "study window" in " ".join(evidence)
                                                                        or re.search(r"config/", error)) else \
              "Data gap: your tables lack what this step needs. Decide with the project owner whether it can run without it."
    elif tb is not None and where:
        cls, fix = "code", "Project owner: the project code fails on data that passed the checks. Send them this report; do not patch locally."
    else:
        cls, fix = "unknown", "Review the log with the project owner."
    fixes.append("Stop and share the incident report with the project owner")
    owner = {"environment": "site (IT/user)", "data": "site", "code": "project owner", "unknown": "site and project owner"}[cls]
    return {"class": cls, "owner": owner, "fixability": fix, "cause": error[:300], "where": where,
            "first_zero": first_zero, "evidence": evidence, "fixes": fixes, "warnings_not_cause": warnings[:5]}


def environment(project: Path, d: dict):
    names = {m.lower().replace("_", "-") for m in re.findall(r"(?:No module named|import) '?([\w.]+)", d["cause"])}
    names |= {"polars", "pandas", "duckdb", "pyarrow", "numpy", "clifpy"}
    try:
        uv = subprocess.run(["uv", "--version"], capture_output=True, text=True, timeout=5).stdout.strip()
    except Exception:
        uv = None
    head = project / ".git" / "HEAD"
    ref = head.read_text().strip() if head.exists() else ""
    if ref.startswith("ref: ") and (project / ".git" / ref[5:]).exists():
        ref = (project / ".git" / ref[5:]).read_text().strip()
    cfg = next(project.glob(".venv/pyvenv.cfg"), None)
    py = re.search(r"version(?:_info)?\s*=\s*([\d.]+)", cfg.read_text()) if cfg else None
    return {"python": py.group(1) if py else f"{platform.python_version()} (CLIF's; no project .venv)", "platform": platform.platform(), "uv": uv,
            "packages": packages(project, names), "free_disk_gb": round(shutil.disk_usage(project).free / 1e9, 1),
            "project_commit": ref[:12] or None}


def report(d: dict, env: dict, step: str, log: Path, log_text: str, attempt: int, changes: list):
    lines = [ANSI.sub("", l) for l in log_text.splitlines() if l.strip()]
    rows = sum(1 for l in lines if TABLE_ROW.search(l))
    tail = [l for l in lines if not TABLE_ROW.search(l)][-20:] + ([f"[{rows} printed table rows removed]"] if rows else [])
    ev = "\n".join(f"- {e}" for e in d["evidence"]) or "- none beyond the error"
    warn = "\n".join(f"- {w}" for w in d["warnings_not_cause"]) or "- none"
    pk = ", ".join(f"{k} {v}" for k, v in env["packages"].items()) or "n/a"
    return f"""
## Attempt {attempt} · @WHEN@

### Changes since the previous attempt
{chr(10).join(changes) or ("- none (first failure in this run)" if attempt == 1 else "- none recorded")}

### Summary
- **Class:** {d['class']}
- **Who fixes it:** {d['owner']}
- **Fixability:** {d['fixability']}
- **Cause:** {d['cause']}{f"  (at `{d['where']}`)" if d['where'] else ''}

### What failed
- Step: `{step}`
- Log: `{log}`
- First count that reached zero: {d['first_zero'] or 'none'}

### Evidence
{ev}

Options for the site:
{chr(10).join(f"{i}. {f}" for i, f in enumerate(d["fixes"], 1))}

Warnings in the log that are not the cause:
{warn}

### Environment
- Python {env['python']} · {env['platform']} · {env['uv'] or 'uv not found'}
- Packages in project .venv: {pk}
- Free disk: {env['free_disk_gb']} GB · project commit: {env['project_commit'] or 'unknown'}

### Log tail
```
{chr(10).join(tail)}
```
"""


def main(run_dir: str, step_log: str, project: str, step: str = ""):
    rd, log, proj = Path(run_dir), Path(step_log), Path(project)
    load = lambda n: json.loads((rd / n).read_text()) if (rd / n).exists() else {}
    log_text = log.read_text(errors="ignore") if log.exists() else ""
    d = diagnose(log_text, proj, load("check.json"), load("scope.json"), years_in_config(proj))
    env = environment(proj, d)
    out, state_f = rd / "incident.md", rd / "incident.state.json"
    state = json.loads(state_f.read_text()) if state_f.exists() else {"attempts": 0, "changes_seen": 0, "user_diffs": {}}
    attempt = state["attempts"] + 1
    changes, agent_files = changes_since(rd, proj, state)
    text = report(d, env, step, log, log_text, attempt, changes)
    # The report is meant to be shared: no absolute paths (they carry the user's name), no PHI.
    text = scrub(text.replace(str(proj) + "/", "").replace(str(Path.home()), "~"))
    text = text.replace("@WHEN@", datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"), 1)  # after scrub: not patient data
    if not out.exists():
        text = HEADER + text
    with out.open("a") as f:
        f.write(text)
    state["attempts"] = attempt
    state_f.write_text(json.dumps(state))
    d["cause"], d["first_zero"] = scrub(d["cause"]), d["first_zero"] and scrub(d["first_zero"])
    print(json.dumps({**d, "environment": env, "report": str(out), "attempt": attempt}, indent=1))


HEADER = """# /run incident report

> Review before sharing. CLIF removes identifiers it can recognize (IDs, MRNs, names given as values, emails, phone numbers,
> dates finer than the year, printed table rows) and includes only aggregates from your tables. Check anyway before sending.

Each failed attempt in this run is appended below, with the changes made since the attempt before it.
"""


def changes_since(rd: Path, proj: Path, state: dict):
    """Changes since the last attempt: the agent's edits in clif (changes.jsonl, written by run.ts), then project files
    that differ from the git commit and were not edited by the agent (changed by the user outside clif). Updates state."""
    out, agent_files = [], set()
    log = rd / "changes.jsonl"
    entries = [json.loads(l) for l in log.read_text().splitlines() if l.strip()] if log.exists() else []
    for e in entries:
        agent_files.add(e["file"])
    for e in entries[state["changes_seen"]:]:
        out.append(f"- agent (in clif) {e['tool']} `{e['file']}`" + (f"\n  ```diff\n{e['diff']}\n  ```" if e.get("diff") else ""))
    state["changes_seen"] = len(entries)
    try:
        st = subprocess.run(["git", "-C", str(proj), "status", "--porcelain"], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return out, agent_files
    for line in st.splitlines():
        f = line[3:].strip().strip('"')
        if f.startswith(("clif_run/", ".venv/")) or f in agent_files or f == "config/config.json":
            continue
        diff = subprocess.run(["git", "-C", str(proj), "diff", "-U0", "--", f], capture_output=True, text=True).stdout
        h = hashlib.sha1((line + diff).encode()).hexdigest()
        if state["user_diffs"].get(f) == h:
            continue  # already reported, unchanged since
        state["user_diffs"][f] = h
        body = [l for l in diff.splitlines() if l[:1] in "+-" and not l.startswith(("+++", "---"))][:20]
        out.append(f"- user (outside clif) {'added' if line.startswith('??') else 'changed'} `{f}`"
                   + (f"\n  ```diff\n" + "\n".join(f"  {l}" for l in body) + "\n  ```" if body else ""))
    return out, agent_files


def demo():
    p = Path("/proj")
    check = {"tables": {"hospitalization": {"file": "x", "timestamps": {"admission_dttm": {"min": "2105-01-01", "max": "2214-01-01"}},
                                            "categories": {"discharge_category": {"site_values": ["expired", "home"]}}}}}
    env = diagnose("Traceback (most recent call last):\n  File \"/proj/a.py\", line 3\nModuleNotFoundError: No module named 'duckdb'", p, {}, {}, {})
    assert env["class"] == "environment", env
    win = diagnose("x: DeprecationWarning: is_in\nAfter dedup: 0 unique patients\nNo decedent found\n01.py FAILED after 14s",
                   p, check, {}, {"config/c.yaml:window_start_year": 2020, "config/c.yaml:window_end_year": 2025})
    assert win["class"] == "data" and win["owner"] == "site" and "study window" in win["evidence"][0], win
    assert win["first_zero"].startswith("After dedup") and win["warnings_not_cause"], win
    assert win["cause"] == "No decedent found", win
    assert win["fixes"][0].startswith("Set window_start_year, window_end_year in config/c.yaml to 2105-2214"), win
    near = diagnose("ValueError: no rows for discharge_category 'Expird'", p, check, {}, {})
    assert near["class"] == "data" and "Fix here" in near["fixability"], near
    code = diagnose("Traceback (most recent call last):\n  File \"/proj/code/02.py\", line 9, in f\nTypeError: unsupported operand", p, {}, {}, {})
    assert code["class"] == "code" and code["where"] == "code/02.py:9", code
    s = scrub("hospitalization_id=20012345 admitted 2105-03-04 12:30:00 MRN: A1234 x@y.org 312-555-1234 count 5 window 2104-2215")
    assert "20012345" not in s and "2105-**-**" in s and "A1234" not in s and "[EMAIL]" in s and "[PHONE]" in s, s
    assert "count 5" in s and "2104-2215" in s and scrub("clif_run/2026-12-07T01-18-09/02.log").endswith("01-18-09/02.log"), s
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        rd = Path(tmp)
        log = rd / "01.log"
        log.write_text("Traceback (most recent call last):\n  File \"/proj/code/02.py\", line 9\nTypeError: bad\n│ 20012345 ┆ 2105-03-04 │")
        main(tmp, str(log), tmp, "python run.py")
        (rd / "changes.jsonl").write_text(json.dumps({"tool": "edit", "file": "config/c.yaml", "diff": "  - a: 1\n  + a: 2"}) + "\n")
        main(tmp, str(log), tmp, "python run.py")
        r = (rd / "incident.md").read_text()
        assert r.count("# /run incident report") == 1 and "## Attempt 1" in r and "## Attempt 2" in r, r
        assert "agent (in clif) edit `config/c.yaml`" in r and "20012345" not in r and "1 printed table rows removed" in r, r
    print("diagnose ok")


if __name__ == "__main__":
    demo() if sys.argv[1:] == ["--test"] else main(*sys.argv[1:5])
