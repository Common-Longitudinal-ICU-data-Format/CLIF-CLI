# /mapping-help

**Status: Active (Template)**

This guide helps you map local clinical concepts (from an EHR) to the standard **mCIDE** (minimum Common ICU Data Elements) required for the CLIF project.

## 1. Understanding the Target: mCIDE

The `mCIDE` standard is a specific set of columns and categories used to describe the basic clinical state of an ICU patient. It is the "minimum" set of data required to make a table useful for a project's purpose.

### The Core `mCIDE` Categories

When mapping, your goal is to ensure the following categories are present in your result set:

1. **`vitals` (Patient State):** HR, BP, Temp, RR, SpO2.
2. **`labs` (Laboratory Results):** Basic labs like Creatinine, Bilirubin, etc.
3. **`medications` (Therapeutics):** Current drugs and dosages.
4. **`respiratory` (Ventilator/Oxygen):** Mode, Settings, Flow.
5. **`microbiology` (Infection):** Cultures, sensitivities.

The `mCIDE` standard uses these categories to partition the data into the standard CLIF table structure.

## 2. Mapping Workflow (The "Mapping Project")

This is a repetitive process you will perform for each table in the project.

### A. Identify the Target

Look at the `config/clif_data_requirements.yaml` file in your project. It lists the tables needed. For example, if `vitals` is listed, you need a source for `vitals`.

### B. Map the Local Column to the Target

For each column in the target table, you must ensure it maps to the correct `mCIDE` category.

**Example: Mapping `vitals` to the `vitals` category**

| Local Source Column | Target Column Name | mCIDE Category | Rationale |
| :--- | :--- | :--- | :--- |
| `HR_BP_HR` | `heart_rate` | `vitals` | The heartbeat rate. |
| `BP_SYS` | `systolic_bp` | `vitals` | The systolic blood pressure. |
| `TEMP_CEL` | `body_temperature` | `vitals` | The body temperature. |

**If a source column is not in the `mCIDE` standard, you must either:**
1. **Drop it** (if it's not in the `clif_data_requirements.yaml`).
2. **Rename it** to the standard name.
3. **Move it to a metadata column** if it's required for the project but not for the `mCIDE` standard.

### C. The `mCIDE` Validation Step

The `clifpy` schema and the `run.md` agent will check if the data meets the requirements. If you have a column that needs a value but the source is missing it, you must define a "default" or "imputed" value.

**The rule of thumb:** If the source data is missing a value that is required for the `mCIDE` standard, that row should be handled according to the project's rules (e.g., dropped or flagged).

## 3. The `clifpy` Tool Check

The `clifpy` library (and the `run.md` agent) will check the data against the official `mCIDE` schema.

If you receive an error like:
`mCIDE Error: Column 'x' not found in mCIDE schema for table 'y'`

**The Fix:**
1. **Rename the column** to match the `mCIDE` standard name.
2. **Ensure the category** column is set to the correct `mCIDE` category (e.g., `vitals`).

## 4. Dealing with Ambiguity

If a source column maps to two different `mCIDE` categories, you must **duplicate the row** to the appropriate table or **create a new column** that includes both values (if the category allows).

**Example: `BP_SYSTOLIC` to `systolic_bp`**
If the schema requires `systolic_bp`, but the source has it under a different name, you must ensure the final CSV/Parquet file has the column `systolic_bp` and the `category` is set to `vitals`.

## s. The `clifpy` Environment Check

The `clifpy` library (loaded in the environment) is the final authority on the schema. If you receive a "mismatch" warning during a run, you must adjust the data types or column names to match the version of the `clifpy` package that the project uses.

## 5. The `run.md` Connection

The `run.md` workflow is the only way to execute the `clif` command.

**The `run.md` invariant:** The `clif` command is the only one that manages the environment and the logging.

---
*This document is a template for internal use. It should be updated as the CLIF system evolves.*