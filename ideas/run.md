# /run: run a CLIF project on this site's tables

**Status: built.** Code: `clif/extension/run.ts`, `clif/scripts/scope.py`, `clif/scripts/check.py`, `clif/scripts/diagnose.py`.

## How to use it

```
git clone <project>        # any CLIF project
cd <project>
clif
/run                       # optional notes: /run only step 1
```

`/run stop` turns the run guardrail off.

## Who does what

Fixed questions, checks and diagnosis are deterministic code: they are fast, repeatable, and don't depend on the small model's judgment. The agent (MedGemma) plans and runs the project, explains failures, and asks how to fix them.

| Step | Done by |
|---|---|
| Is this a CLIF project? Scope, table checks, config questions, gap questions | Code (`run.ts`, `scope.py`, `check.py`) |
| Plan the commands, run them, explain results | Agent |
| Failure cause, class, suggested fixes, incident report | Code (`diagnose.py`), explained by the agent |
| Guardrail and command approval | Code (`run.ts` hooks) |

## Workflow

1. **Project check.** The project is the folder clif was started in. Its README must mention CLIF, or `/run` stops.

2. **Scope** (`scope.py`, about 0.2 s). A static text scan; no project code runs.
   - **Tables and columns.** Taken from a requirements YAML that names CLIF tables, if there is one (e.g. `config/clif_data_requirements.yaml`). Otherwise from the README and code: `clif_<table>` or a quoted `"<table>"`, and identifiers that are columns of that table in the CLIF schema.
   - **Categories.** Quoted strings that match a permissible value in `clif/skills/clif-icu/schemas`, on `*_category`, `*_type`, `*_format` or `*_group` columns.
   - **Also found.** The config template, the environment file (`uv.lock`, `requirements.txt`, `renv.lock`, …), entry points, and the run commands given in the README's code blocks.

3. **Config.** The project's config is created from its template (e.g. `config/config_template.json` becomes `config/config.json`).
   - **Tables folder.** Only the folder is asked; parquet or csv is detected from the `clif_*` file names. A folder with no CLIF files is asked again.
   - **Site name and timezone.** Asked if the template has those keys.
   - **On reruns.** The saved values are shown: Use these / Change them / Stop. Only this config is reused between runs.

4. **Table check** (`check.py`, polars lazy scans, about 1 s on 1 GB). Each table gets one line: ✓ ok, ~ category values with no rows, ✗ blocker. It checks:
   - that the file exists
   - missing and all-null columns, and null %
   - row counts per needed category value, and the site's own values
   - whether timestamps are tz-aware, and their date range
   - the local-time admission peak, as a timezone sanity check

   Parquet footers hold row counts and column statistics, and only the needed columns are read, so the check is fast. It returns counts only, never rows.

5. **Gaps.** Blockers (required tables), warnings (optional tables) and missing category values. For each one, the user picks: proceed without it / it has another name at this site / stop. "Proceed without all of them" accepts every gap at once.

6. **Approval mode.** The user is shown the README's run commands and picks: approve each command / run unattended / stop.

7. **Agent runs it.** The agent gets the config, the accepted gaps, the timezone check, the environment file, the entry points and the README commands. It plans one path (a README may list alternatives) and runs one command per bash call.
   - Every non-read-only command runs in the project folder with `set -o pipefail`, logged in full to `clif_run/<ts>/NN.log`.
   - Only the last 30 lines go back to the model, because the 32k context fills fast otherwise.

8. **Failure diagnosis.** When a command fails, `diagnose.py` runs before the model sees the result. It reads the log, the table checks, the project config and the environment, and works out:
   - **Cause.** The last traceback or error line. A `FAILED` banner points to the line before it. Deprecation and other warnings are listed as not the cause.
   - **First zero.** The first log line where a count reaches 0, because empty cohorts start upstream of the final error.
   - **Evidence.**
     - `table.column` references checked against the table check
     - near matches between quoted values and the site's values
     - config `*year*` settings compared with the data's dates
   - **Environment.** Package versions from the project's `.venv`, the Python version, `uv`, free disk and the project's git commit.

   The failure is then classed:

   | Class | Who fixes it | The agent |
   |---|---|---|
   | data / site config | site, often on the spot | asks which suggested fix to apply, changes only that, reruns |
   | code | project owner | doesn't patch; points to the report |
   | environment | site IT / user | checks locally, says what to install or change |
   | unknown | both | points to the log and report |

9. **Incident report.** `clif_run/<ts>/incident.md` is written for the site to share with the project owner. It contains:
   - a summary (class, who fixes it, cause)
   - the step that failed and the first zero
   - the evidence and suggested fixes
   - the warnings ruled out
   - the environment
   - a 20-line log tail

   Paths are project-relative, with no home folder or username. Its header says to review it before sharing, because log lines can contain data values.

10. **Success.** The agent says where the outputs are, which are aggregate (shareable) and which stay on site. It never prints patient rows.

## Guardrail (while a run is active)

**Allowed:**
- environment setup: `uv sync`, `uv venv`, `uv pip install -r`, `pip install -r`, `python -m venv`, `renv::restore()`
- writes inside the project
- reads inside the project, the CLIF tables folder, and CLIF's own reference files

**Blocked:**
- network tools and libraries: curl, wget, ssh, scp, rsync, `git push`/`clone`/`fetch`/`pull`, cloud CLIs, `requests`, `urllib`, …
- `http(s)://` URLs
- installing a single package
- writes or reads outside those folders

Commands need approval unless the user chose unattended. Read-only commands (ls, cat, grep, …) don't need approval.

**Limit:** this checks the agent's tool calls by keyword, not an OS boundary. For hard isolation, run clif in a network-restricted container.

## Files a run writes

| File | What |
|---|---|
| `config/config.json` (or the template's name) | site settings the project reads; reused by later runs |
| `clif_run/<ts>/scope.json` | what the project needed, at that run |
| `clif_run/<ts>/check.json` | what the tables had, at that run (aggregates) |
| `clif_run/<ts>/NN.log` | full output of each command |
| `clif_run/<ts>/incident.md` | failure report, only if a step failed |

## Known limits

- **The scan is static.** Names built at runtime (`f"clif_{t}"`) or categories loaded from data files can be missed.
- **Logic problems only show at run time.** Rules that aren't table requirements, such as a study window that doesn't match the data's dates, surface only when a step runs. They are caught by the diagnosis, not the pre-check.
- **E4B is a small model.** It can still misread a situation. The diagnosis and the fixed questions are there so it doesn't have to work things out alone.

## Open questions

- Whether the incident report should be uploaded to clif-icu.com (aggregates only, with user approval per upload). Depends on `/login`.
- Linux network isolation (netns or firewall) for sites that need more than the keyword guardrail.
