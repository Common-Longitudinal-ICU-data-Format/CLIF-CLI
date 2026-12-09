# /run

**Status: Active (Technical Reference)**

This is the primary guide for the `clif` command execution (the `run.md` workflow). This command orchestrates the project's execution, including data checks and logging.

## ll. How to Run

The core command is `clif`. It is designed to be run within the project's directory.

### A. Basic Execution

```bash
clif
```

The command performs the following actions:

1. **Checks Local Environment:** It verifies the `uv` environment and the presence of the `clif` installation.
2. **Sets Up the Session:** It loads the project's configuration (from `config/config.json` or the template).
3. **Defines the Scope:** It checks if the project is in a valid "CLIF project" directory (by checking for a `README` that mentions CLIF).
4. **Executes the Action:** It executes the next set of commands in the pipeline.

### B. The `clif` Core Flags

The `clif` command is designed to be **non-destructive** and **log-driven**.

- **`--unattended`:** Runs the command without human intervention (e.g., clicking 'Approve' on the agent's output).
- **`--next`:** Runs the next step in the pipeline (e.g., if the first run had failures, this runs the next set of commands).
- **`--stop`:** Stops the run and exits immediately.

## 3. The Two Execution Modes

The `clif` command is designed to handle different project requirements.

### A. Standard Mode (Interactive)

When you run `clif`, the agent will prompt you for approval before executing sensitive commands.

1. **Step 1: Check the Project.** The agent checks the `README` and the `config` file to verify the project's context.
2. **Step 2: Run Commands.** The agent proposes a set of commands (e.g., `python -m clif.scripts.check`, `ls`, etc.).
3. **Approval:** You will see the proposed commands and their expected output. You must select:
   - `Approve each command` (Recommended for the first run).
   - `Run unattended` (Saves the decision for the next run).
   - `Stop` (Exits the command).
4. **Execution:** The agent executes the first approved command.
5. **Next Step:** If the first command completes, the agent immediately prompts for the next command.

### B. Unattended Mode (Automated)

If you chose `Run unattended` in the previous step, the agent will:
1. **Execute the Command:** The agent runs the command (e.g., `python -m clif.scripts.check`).
2. **Log and Report:** The output is logged, and the failure/success is reported.
3. **Propagate:** The agent moves to the next step automatically.

## 4. The `clif` Command Secrets

The `clif` command is designed to be **non-destructive** and **log-driven**.

- **No Data Output:** The command will **never** print the actual data rows (e.g., patient names, lab values) to the console. It only prints the result of the command (e.g., `100 rows loaded`).
- **The `run.md` Contract:** The `clif` command is the mechanism that executes the logic defined in `run.md` (the `run.ts` and `scope.py` logic).

## 5. Troubleshooting and Errors

If a `clif` command fails, the agent will run `clif/scripts/diagnose.py` and present the result to you.

- **The Diagnostic Output:** The diagnostic output shows the **last 3 lines** of the log, the error message, and a suggestion on how to fix it (e.g., "Rename the column").
- **The Log Path:** You can find the full execution log at: `clif_run/<timestamp>/NN.log`.
- **The Fix:** If a command fails, you must **fix the code or the data** (in the source files or the `config/` folder) before you can re-run the `clif` command.

## 6. The `run.md` Guarantee

The `clif` command is the only way to execute `run.md`. If you see the `run.md` logic (e.g., `run.ts` or the `scope.py` loop), you are interacting with the `clif` command.

## 7. The `run.md` Invariant

The `run.md` file contains the static configuration of the project (e.g., `config/config.json`). The `clif` command is the only tool that uses this file to perform the runs.

---
*This document is a template for internal use. It should be updated as the CLIF system evolves.*