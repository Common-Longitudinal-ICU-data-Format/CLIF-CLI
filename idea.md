# CLIF CLI: command ideas

One file per command in `ideas/`, describing its workflow. Built commands describe what the code does; ideas describe the plan.

| Command | Status | What it does | Workflow |
|---|---|---|---|
| `/run [notes]` | built | Runs the CLIF project in the current folder on this site's tables: scope, table check, gap questions, agent-run plan, failure diagnosis and incident report | [ideas/run.md](ideas/run.md) |
| `/login` | idea | Links this install to a site on clif-icu.com. | [ideas/login.md](ideas/login.md) |
| `/updates` | idea | Lists runs requested for this site that it has not run yet. | [ideas/updates.md](ideas/updates.md) |
| `/mapping-help` | idea | Helps map local concepts to the CLIF mCIDE for one table. | [ideas/mapping-help.md](ideas/mapping-help.md) |
| `/etl-help` | idea | Helps build the ETL from the EHR into a CLIF table. | [ideas/etl-help.md](ideas/etl-help.md) |

## Open questions

- **Network:** `/login` and `/updates` must reach clif-icu.com, but `cli.mjs` refuses non-local requests today. Options:
  - Run them as `clif login` / `clif updates` outside Pi, like `clif pull`.
  - Allow just that one host in the `cli.mjs` fetch guard.
  
  Either way, only the token, site ID and run metadata cross the network. Never data.
- **Name clash:** `/login` is one of the Pi commands CLIF removes. It needs to be our own command under that name.
- **Run format:** how a run's project code and expected outputs are delivered (git repo, zip from clif-icu.com).
- **Results:** whether and how results are sent back to clif-icu.com. Aggregates only, and the user approves each upload.
