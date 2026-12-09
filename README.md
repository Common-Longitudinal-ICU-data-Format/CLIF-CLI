<p align="center"><img src="assets/clif-pet.svg" width="192" alt="CLIF, the CLIF CLI puppy, at a laptop with a medical cross"></p>

# CLIF CLI

A local-only coding agent for ICU data in the [CLIF](https://clif-consortium.github.io/website/) format.
It runs Google's MedGemma 2 on your own machine, so protected health information (PHI) never leaves it.
Built on the [Pi](https://pi.dev) agent harness, with the `clif-icu` skill bundled.

![CLIF CLI in a terminal: the puppy and banner, MedGemma 2 E4B listing the clif_demo tables on MLX, the /nerd panel tracing thinking and tool calls, and the status line with branch, tokens, context, tps and ttft](assets/screenshot.png)

## Status and support

**Work in progress.** Commands and defaults may still change between versions.

| Platform | Support |
|---|---|
| macOS, Apple Silicon | tested on a MacBook Air M4 (16 GB) with MedGemma 2 E4B on MLX |
| Linux | supported by the installer, **not tested yet** |
| Windows | not supported |

The 26B-A4B configuration is not tested yet either. Report problems and requests in [GitHub issues](https://github.com/Common-Longitudinal-ICU-data-Format/CLIF-CLI/issues). Never paste patient data into an issue.

## Install (macOS Apple Silicon; Linux untested)

```bash
curl -fsSL https://raw.githubusercontent.com/Common-Longitudinal-ICU-data-Format/CLIF-CLI/main/install.sh | bash
```

Then download a model. MedGemma is gated: accept the license on Hugging Face for
[google/medgemma-2-E4B-it](https://huggingface.co/google/medgemma-2-E4B-it) (and the 26B repo if you use it).
`clif pull` asks for a token on first use.

| Command | Model | Runtime | Notes (MacBook Air M4, 16 GB) |
|---|---|---|---|
| `clif pull e4b mlx` | MedGemma 2 E4B | MLX | fastest: ~33 tok/s, ~2 s per tool step, ~5 GB RAM |
| `clif pull 26b mlx` | MedGemma 2 26B-A4B | MLX | most capable; needs 24 GB+ RAM; used by default when downloaded and it fits |
| `clif pull qwen4 omlx` | Qwen4 35B-A3B (general, not medical) | [oMLX](https://github.com/jundot/omlx) | needs 48 GB+ RAM; ~36 GB download; pick it in `/llm-run-config`. Weights from `unsloth/Qwen4-35B-A3B-MLX-4bit`, pulled without the repo's Python files (no remote code). oMLX is pinned to an audited commit and runs headless with no disk prompt cache |

On a Mac, models always run with MLX on the Apple GPU. The context window is 128k tokens, and the conversation is compacted (summarized, keeping the most recent part) once it reaches 40% of that, so the model never works with a nearly full context. Custom servers get 32k, compacted at 40% too.

Linux (not tested yet): start any OpenAI-compatible local server (vLLM, SGLang, llama.cpp) and choose **Custom** in `/llm-run-config`.

## Use

```bash
cd my-clif-project
clif
```

- `/llm-run-config` switches between the configurations above and shows what each one gives you.
- **Shift+Tab** (or `/thinking`) turns MedGemma's thinking on or off. It starts off, which is fastest; on is slower but reasons before answering.
- `/nerd` opens a side panel (right quarter) that traces the agent: thinking, every tool call with result and time, HTTP requests by host, agent network attempts, and the conversation tree. Use `/tree` to jump to another branch; the panel follows it.
- `/run [notes]` runs the CLIF project you started clif in: clone the project, `cd` into it, run `clif`, then `/run`. It checks the README names CLIF, asks for your CLIF tables folder (parquet or csv, read from the file names), scopes the tables, columns and category values the project uses and checks your tables have them (fast polars scans, counts only), then asks you about each gap with multiple-choice questions, writes the project config, then hands the agent the README's run commands and the scan results: the agent plans the run itself (you approve each command or let it run unattended), and every command is logged to `<project>/clif_run/<ts>/`. Scope and table checks are redone on every run; only the project config (tables folder, site, timezone) is reused. If a step fails, `scripts/diagnose.py` works out the cause from the log, the table checks and the environment, classes it as data/site config (fix it here), code (for the project owner) or environment, offers fixes, and writes `clif_run/<ts>/incident.md` to share with the project owner. The report is appended, never overwritten: each failure in a run adds an attempt that starts with what changed since the last one (the agent's edits in clif, files the user changed outside clif). CLIF strips identifiers it can recognize (IDs, MRNs, emails, phone numbers, dates finer than the year, printed table rows) and the agent is told to keep PHI out of anything meant to leave the site; still review before sharing. A rerun shows the saved tables folder, site and timezone and asks whether to use them. If the agent writes commands as text instead of calling the bash tool, or ends its turn before any command ran, clif tells it nothing ran and to make the call (twice at most). `/run stop` ends the run guardrail. Full workflow: [ideas/run.md](ideas/run.md).
- `/pet` toggles CLIF, the puppy beside the header. It reacts to the agent (types while it works, sleeps when idle, gets hungry); `/pet feed` and `/pet pat` look after it, and `/pet <red|orange|yellow|green|blue|indigo|violet>` recolors it.
- The status line shows the run config, git branch, tokens in and out, how much of the context is used, and the last reply's speed: tps (output tokens per second) and ttft (time to first token, from request to the first streamed token), with a note that the conversation is auto-compacted at 40%.
- When MedGemma starts repeating itself (the same paragraph again and again), clif stops the reply and keeps one copy.
- `/exit` (or `/quit`, Ctrl+D) quits. All clif windows share one model server, which stops when the last of them closes, however it closes (quit, terminal closed, crash, `kill -9`); closing one window never stops the server another is using. `clif close` (in any terminal) stops it right away; open windows start it again on their next message.
- `/skill:clif-icu` forces the CLIF skill; the model also loads it on its own for CLIF questions.

## How it stays local

- **No outside requests from Pi.** [`clif/cli.mjs`](clif/cli.mjs) refuses every HTTP request that is not to this machine or to the custom endpoint you confirmed.
- **`/run` guardrail.** During a run the agent may set up the project's environment (`uv sync`, `renv::restore()`), but commands that reach other hosts (curl, git push, HTTP URLs, …) are blocked, writes stay inside the project folder and reads inside the project, the CLIF tables and CLIF's reference files. It is a check on the agent's tool calls, not an OS boundary: for hard isolation run clif in a network-restricted container.
- **Pi trimmed to what CLIF needs.** [`clif/cli.mjs`](clif/cli.mjs) runs Pi's library build with `/share`, `/bug`, `/login`, `/logout`, `/model`, `/scoped-models`, `/changelog` and Pi's built-in extensions (llama.cpp, MCP, codemode, tool-search) removed. The Anthropic, Google and AWS SDKs are replaced by a stub that refuses to load ([`clif/deps`](clif/deps), installed with `npm ci` from a committed lockfile).
- Pi runs with `--offline`, an isolated config dir (`~/.clif/agent`), and cloud API keys stripped from the environment.
- The only registered model provider is `clif-local`; switching to any other model is reverted.
- **Model servers are sandboxed.** Every server clif starts (MLX, oMLX) runs under a macOS sandbox ([`clif/sandbox/loopback-only.sb`](clif/sandbox/loopback-only.sb)) that allows network traffic to this machine only: whatever code runs inside, the server, model files or a dependency, cannot reach another host. This is an OS boundary, unlike the `/run` guardrail.
- Model servers bind to `127.0.0.1`. A custom endpoint that is not on this machine requires explicit confirmation.
- Pi has no telemetry: its telemetry package is no-op interfaces, and a monitored run opened only loopback sockets.

Sessions are saved unencrypted in `~/.clif/agent/sessions`; use full-disk encryption.

## Layout

- `assets/` README images: the terminal screenshot, and the puppy SVG (rendered from the pixel art in `clif/extension/pet.ts`)
- `clif/` the CLI: launcher (`bin/clif`), entry that trims Pi (`cli.mjs`), pinned dependencies (`deps/`), Pi extensions, model pull script, bundled skill
- `install.sh` installer
- `bench/RESULTS.md` runtime benchmarks behind the defaults
