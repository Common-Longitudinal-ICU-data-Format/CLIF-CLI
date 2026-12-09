# /etl-help

**Status: Active (Template)**

This guide provides the necessary steps and standard practices for building the ETL process from EHR data (e.g., Epic) into CLIF-compliant tables.

## 1. Prerequisites

- Access to the source data (SQL views, CSVs, or Parquet files) for the target site.
- The `clifpy` environment is set up in your project's `.venv`.
- You have the `config/` folder structure with `clif_data_requirements.yaml` (or a similar file).

## 2. Standard ETL Workflow

### A. Source Identification (The SQL/CSV layer)
- **Identify the target table:** The source must correspond to one of the standard CLIF tables (e.g., `vitals`, `labs`, `medications`).
- **Filter to the site:** Ensure the source data is already filtered to the relevant hospital site's `hospitalization_id` range.
- **Define the partitioning:** If the data is partitioned by date, ensure your SQL query respects this.

### B. The `clifpy` Load Process (The Python layer)
The ETL must follow these rules for compatibility:

1. **Load the Data:** Use `pandas` or `polars` to read the source.
2. **Apply to the CLIF Schema:**
   - **Renaming:** Map source column names to the CLIF column names (e.g., `HR` -> `heart_rate`).
   - **Type Casting:** Ensure the data types match the `clifpy` schema (e.g., timestamps should be `datetime64[ns]`, rates should be `float64` or `int64`).
3. **The `write` Step:** Write the data into the `data/` folder of the project as a Parquet file (or CSV, depending on the project setup). The file should be named following the pattern: `clif_<table_name>.parquet` (or `.csv`).
4. **Check the Data:** Run the `clif/scripts/check.py` script against the new file. This is critical for the `run.md` workflow.

## 3. Validation and Conflict Resolution

### A. Categorization (The `mCIDE` Step)
The data must contain the necessary `_category` and `s_type` columns that define the `mCIDE` requirements.
- **Rule:** If a column is not used in the `mCIDE` schema, it must be dropped or moved to a "metadata" column.
- **The `mCIDE` Target:** The final table should only contain the columns required for the minimum common data elements.

### B. The `clifpy` Environment Check
The `clifpy` library (loaded in the environment) is the final authority on the schema. If you receive a "mismatch" warning during a run, you must adjust the data types or column names to match the version of the `clifpy` package that the project uses.

## 4. The `run.md` Connection

The ETL process is only complete once the `run.md` workflow can:
1. **Detect the new file:** The `run.md` script must be able to find the new file in the `data/` folder.
2. **Validate it:** The `run.md` script runs the table check (`check.py`). If it fails, the ETL process must be fixed.
3. **Include it:** The agent (running `run.md`) should include the new table in its scope and run the checks.

## 5. Example: Loading `vitals`

If you are creating the `vitals` table:

1. **Source:** A SQL view that extracts HR, BP, and Temp from the EHR.
2. **Python Script:**
   - `df = pd.read_sql(query, db_connection)`
   - `df = df.rename(columns={'HR': 'heart_rate', 'BP_SYS': 'systolic_bp', ...})`
   - `df['category'] = 'vitals'`
   - `df.to_parquet(f'data/clif_vitals.parquet')`
3. **Validation:** Run `python -m clif.scripts.check vitals` (if that is the standard call).
4. **Submit:** `git add data/clif_vitals.parquet` and prepare for the `run.md` workflow.

---
*This document is a template for internal use. It should be updated as the CLIF system evolves.*