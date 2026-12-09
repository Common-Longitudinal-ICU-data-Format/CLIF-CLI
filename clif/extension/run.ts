// /run [notes]: run the CLIF project in the folder clif was opened in (the user clones it and starts clif there), on this site's tables. Python does the fast, deterministic part
// (scripts/scope.py: what the project needs; scripts/check.py: what the tables have, polars, aggregates only;
// scripts/diagnose.py: why a step failed, incident report). The agent plans and runs the project under a guardrail:
// project environment setup is allowed, anything beyond the project's folder or to an outside host is not.
// Workflow: ideas/run.md
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fencedCommands, sameCommand } from "./loop.ts";

const HOME = process.env.CLIF_HOME ?? join(homedir(), ".clif");
const APP = process.env.CLIF_APP ?? join(HOME, "app"); // set by bin/clif
const PY = join(HOME, "venv", "bin", "python");

// Environment setup the user allows (packages come from PyPI/CRAN), as a whole command.
const SETUP = /^\s*(uv (sync|lock|venv|pip (install|sync) -r)|pip3? install -r|python3? -m venv|Rscript -e ["']?renv::(restore|init))\b[^;&|`$]*$/;
const READ_ONLY = /^\s*(ls|cat|head|tail|wc|pwd|grep|rg|find|file|du|which|echo|uv --version|python3? --version)\b[^;&|`$>]*$/;
// ponytail: keyword guard on commands the model writes, not a kernel boundary. A site that needs hard
// isolation should run clif in a network-restricted container/netns. Bash redirects (> /elsewhere) are not
// path-checked: the per-command approval covers them until the user switches to unattended.
const NET = /\b(curl|wget|ncat|nc|telnet|ssh|scp|sftp|ftp|rsync|git\s+(push|clone|fetch|pull|remote)|gh|aws|gcloud|gsutil|az|http\.server|socket|requests|urllib|httpx|aiohttp|smtplib|pip3?\s+install|uv\s+(add|pip\s+install))\b|https?:\/\//i;

type Scope = {
	project: string;
	tables: string;
	dir: string;
	unattended?: boolean;
	steps: Map<string, { cmd: string; log: string }>;
	nudges: number; // "nothing ran" nudges since the last command ran
	declined?: boolean; // the user said "Don't run": the agent asks them, no nudge
};
// Each /run's deterministic phases (scan, config, table check, gaps, plan) for the nerd panel's conversation tree.
export type RunRec = {
	start: number;
	end?: number;
	project: string;
	state: "running" | "agent" | "stopped" | "failed";
	now?: string; // what it is doing right now
	waiting?: boolean; // a question is open for the user
	phases: { mark: string; label: string; detail: string; lines?: string[] }[];
};
const g = globalThis as unknown as { __clifRuns?: RunRec[]; __clifRender?: () => void };
const expand = (p: string) => p.replace(/^~(?=$|\/)/, homedir());
const within = (p: string, root: string) => {
	const r = relative(root, p);
	return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};

export default function (pi: ExtensionAPI) {
	let scope: Scope | undefined;

	pi.on("session_shutdown", () => void (scope = undefined));

	// During a run the project folder is the working directory: relative paths and commands start there.
	pi.on("tool_call", async (e, ctx) => {
		if (!scope) return;
		const input = e.input as { command?: string; path?: string };
		const deny = (reason: string) => ({ block: true, reason: `CLIF /run guardrail: ${reason}` });
		if (e.toolName === "bash") {
			const cmd = input.command ?? "";
			if (!SETUP.test(cmd) && NET.test(cmd)) return deny("no network or outside services during a run (environment setup like `uv sync` is allowed).");
			// The user approves commands (the model can't be trusted to ask), or lets the rest run unattended.
			if (!scope.unattended && !READ_ONLY.test(cmd)) {
				const rec = g.__clifRuns?.at(-1);
				if (rec) rec.waiting = true;
				const pick = await ctx.ui.select(`Run in ${scope.project}?\n  ${cmd}`, ["Run", "Run this and every later command (unattended)", "Don't run"]);
				if (rec) rec.waiting = false;
				if (!pick || pick === "Don't run") return (scope.declined = true), deny("the user declined this command. Ask what to do instead.");
				if (pick.startsWith("Run this and")) scope.unattended = true;
			}
			const cd = `cd ${JSON.stringify(scope.project)}`;
			if (READ_ONLY.test(cmd)) return void (input.command = `${cd} && ${cmd}`);
			// Every other command is logged in full, but only its tail goes back to the model (32k context);
			// pipefail keeps its exit code, so a failure fails the tool call and gets diagnosed.
			const log = join(scope.dir, `${String(scope.steps.size + 1).padStart(2, "0")}.log`);
			scope.steps.set(e.toolCallId, { cmd, log });
			scope.nudges = 0;
			scope.declined = false;
			input.command = `set -o pipefail && ${cd} && ( ${cmd} ) 2>&1 | tee ${JSON.stringify(log)} | tail -n 30`;
			return;
		}
		if (!["read", "write", "edit", "grep", "find", "ls"].includes(e.toolName)) return;
		const p = resolve(scope.project, expand(input.path ?? "."));
		input.path = p; // ls/grep/find default to the project too
		if (e.toolName === "write" || e.toolName === "edit")
			return within(p, scope.project) ? undefined : deny(`writes stay inside the project (${scope.project}).`);
		if (![scope.project, scope.tables, APP].some((r) => within(p, r)))
			return deny("reads stay inside the project, the CLIF tables folder and CLIF's own reference files.");
	});

	// A plan step failed: diagnose it in code (scripts/diagnose.py) and hand the model the diagnosis, not just the log.
	pi.on("tool_result", async (e) => {
		if (!scope) return;
		// Agent edits during a run go to changes.jsonl: the next incident attempt lists what changed before it failed again.
		if ((e.toolName === "edit" || e.toolName === "write") && !e.isError) {
			const inp = e.input as { path?: string; content?: string; oldText?: string; newText?: string; edits?: { oldText: string; newText: string }[] };
			const edits = inp.edits ?? (inp.oldText !== undefined ? [{ oldText: inp.oldText, newText: inp.newText ?? "" }] : []);
			const lines = (s: string, mark: string) => s.split("\n").map((l) => `  ${mark} ${l}`);
			const diff = edits.flatMap((x) => [...lines(x.oldText, "-"), ...lines(x.newText, "+")]).slice(0, 20).join("\n");
			const file = relative(scope.project, inp.path ?? "");
			const entry = { time: new Date().toISOString(), tool: e.toolName, file, diff: diff || `  (wrote ${inp.content?.split("\n").length ?? 0} lines)` };
			appendFileSync(join(scope.dir, "changes.jsonl"), `${JSON.stringify(entry)}\n`);
			return;
		}
		if (e.toolName !== "bash" || !e.isError) return;
		const step = scope.steps.get(e.toolCallId);
		if (!step) return;
		const r = await pi.exec(PY, ["-I", join(APP, "scripts", "diagnose.py"), scope.dir, step.log, scope.project, step.cmd]);
		if (r.code) return;
		const d = JSON.parse(r.stdout);
		const text = e.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		return {
			content: [{
				type: "text",
				text: `${text}\n\nCLIF diagnosis (computed from the log, the table checks and the environment):
- class: ${d.class} · who fixes it: ${d.owner}
- cause: ${d.cause}${d.where ? ` (at ${d.where})` : ""}
- ${d.fixability}${d.first_zero ? `\n- first count to reach zero: ${d.first_zero}` : ""}${d.evidence.map((x: string) => `\n- evidence: ${x}`).join("")}${d.warnings_not_cause.length ? "\n- warnings in the log are NOT the cause" : ""}
- suggested fixes: ${d.fixes.map((f: string, i: number) => `${i + 1}. ${f}`).join("  ")}
- incident report: ${d.report} (attempt ${d.attempt} appended; earlier attempts stay above it)`,
			}],
		};
	});

	// MedGemma sometimes writes the commands in ```bash blocks instead of calling the bash tool, then reports
	// output it never saw ("Success: 01_….py", made-up log paths): nothing ran. A reply that ends the turn with
	// no tool call, before any command ran or showing commands that were never run, gets told so (twice at most).
	pi.on("agent_end", (e) => {
		if (!scope || scope.declined || scope.nudges >= 2) return;
		const last = e.messages.findLast((m) => m.role === "assistant");
		// toolUse without calls is a dropped tool call: index.ts retries that one. Aborted = the user's Esc.
		if (!last || last.role !== "assistant" || last.stopReason !== "stop" || last.content.some((c) => c.type === "toolCall")) return;
		const ran = [...scope.steps.values()].map((s) => s.cmd);
		const text = last.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		const unrun = fencedCommands(text).filter((c) => !READ_ONLY.test(c) && !ran.some((r) => sameCommand(r, c)));
		if (ran.length && !unrun.length) return;
		scope.nudges++;
		pi.sendMessage(
			{
				customType: "clif-run-nudge",
				display: true,
				content: `CLIF: ${ran.length ? `these commands never ran: ${unrun.join(" ; ")}` : "no command has run yet in this /run"}. Commands written in \`\`\` blocks do not run, and there is no output to report until a bash tool call returns it: do not describe results you have not seen. Call the bash tool now with the next command of your plan${unrun[0] ? ` (${unrun[0]})` : ""}, one command per call. If you cannot run anything, say why in one line.`,
			},
			{ triggerTurn: true },
		);
	});

	pi.registerCommand("run", {
		description: "Run a CLIF project on this site's tables: check feasibility, ask about gaps, plan, execute",
		handler: async (args, ctx) => {
			const notes = args.trim();
			if (notes === "stop") {
				scope = undefined;
				return ctx.ui.notify("Run guardrail off.", "info");
			}
			const project = ctx.cwd;
			const rec: RunRec = { start: Date.now(), project: basename(project), state: "running", now: "reading the README", phases: [] };
			(g.__clifRuns ??= []).push(rec);
			const step = (mark: string, label: string, detail = "", lines?: string[]) => (rec.phases.push({ mark, label, detail, lines }), g.__clifRender?.());
			const doing = (now: string) => ((rec.now = now), g.__clifRender?.());
			const asking = async <T>(p: Promise<T>) => {
				rec.waiting = true;
				g.__clifRender?.();
				try {
					return await p;
				} finally {
					rec.waiting = false;
				}
			};
			const ui = {
				select: (...a: Parameters<typeof ctx.ui.select>) => asking(ctx.ui.select(...a)),
				input: (...a: Parameters<typeof ctx.ui.input>) => asking(ctx.ui.input(...a)),
			};

			const dir = join(project, "clif_run", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
			const py = async (script: string, ...a: string[]) => {
				const r = await pi.exec(PY, ["-I", join(APP, "scripts", script), ...a]);
				if (r.code) throw new Error(`${script}: ${r.stderr.slice(-400)}`);
				const out = JSON.parse(r.stdout);
				out.__save = () => (mkdirSync(dir, { recursive: true }), writeFileSync(join(dir, script.replace(".py", ".json")), r.stdout));
				return out;
			};
			const stop = (why = "Run stopped.", mark = "■") => {
				scope = undefined;
				rec.state = mark === "✗" ? "failed" : "stopped";
				rec.end = Date.now();
				rec.now = undefined;
				step(mark, mark === "✗" ? "failed" : "stopped", why);
				ctx.ui.notify(why, "info");
			};
			try {
				// 1. A CLIF project says so in its README.
				const readme = readdirSync(project).find((f) => /^readme(\.(md|rst|txt))?$/i.test(f));
				if (!readme || !/\bclif\b/i.test(readFileSync(join(project, readme), "utf8")))
					return stop(`${project} is not a CLIF project (no README mentioning CLIF). Start clif in the project's folder, then /run.`);

				step("✓", "project", `${readme} mentions CLIF`);
				doing("scanning the code for CLIF tables");
				// 2. What the project needs (static scan of README and code, no project code runs).
				const s = await py("scope.py", project);
				if (!Object.keys(s.tables).length) return stop(`No CLIF tables named in ${project}'s README or code.`);
				s.__save();
				ctx.ui.notify(`Scanned ${project} now: ${Object.keys(s.tables).length} CLIF tables (from ${s.requirements_file ?? "README and code"})`, "info");
				step("✓", "scan", `${Object.keys(s.tables).length} tables from ${s.requirements_file ?? "README and code"}`, Object.keys(s.tables));
				doing("project settings");

				// 3. Project config: reuse it, or fill the template's standard keys by asking (deterministic, no model).
				const tpl: string | null = s.config_template;
				const cfgRel = tpl ? tpl.replace(/[_.-]?template/i, "") : "config/config.json";
				const fresh = !existsSync(join(project, cfgRel)); // a template's default timezone is not the site's
				let config: Record<string, unknown> = {};
				try {
					config = JSON.parse(readFileSync(join(project, cfgRel), "utf8"));
				} catch {
					if (tpl?.endsWith(".json")) config = JSON.parse(readFileSync(join(project, tpl), "utf8"));
				}
				const placeholder = (v: unknown) => typeof v !== "string" || !v || /your|path\/to|example/i.test(v);
				const keys: string[] = s.config_keys ?? ["tables_path"];
				// Only the folder is asked; the format (parquet or csv) is read from the file names in it.
				const clifFiles = (d: string) => {
					try {
						return readdirSync(d).filter((f) => /^clif_\w+\.(parquet|csv)$/.test(f));
					} catch {
						return [];
					}
				};
				const tablesOk = () => !placeholder(config.tables_path) && clifFiles(resolve(project, String(config.tables_path))).length > 0;
				// Saved answers from an earlier /run: show them instead of reusing them silently.
				let ask = fresh;
				if (!fresh && tablesOk()) {
					const n = clifFiles(resolve(project, String(config.tables_path))).length;
					const saved = await ui.select(
						`Saved settings in ${cfgRel}:\n  tables: ${config.tables_path} (${n} CLIF files)\n  site: ${config.site_name ?? "-"} · timezone: ${config.timezone ?? "-"}`,
						["Use these", "Change them", "Stop"],
					);
					if (!saved || saved === "Stop") return stop();
					ask = saved === "Change them";
				}
				let prompt = "Where are this site's CLIF tables? (folder path)";
				while (ask || !tablesOk()) {
					const t = await ui.input(ask && tablesOk() ? `${prompt} Enter keeps ${config.tables_path}` : prompt, "");
					if (t === undefined) return stop();
					if (t.trim()) config.tables_path = resolve(ctx.cwd, expand(t.trim()));
					else if (!tablesOk()) return stop();
					if (tablesOk()) break;
					prompt = `No clif_*.parquet or clif_*.csv files in ${config.tables_path}. Folder with the CLIF tables:`;
				}
				const found = clifFiles(resolve(project, String(config.tables_path)));
				const fmts = [...new Set(found.map((f) => f.split(".").pop()))].join(" + ");
				ctx.ui.notify(`Found ${found.length} CLIF tables (${fmts}) in ${config.tables_path}`, "info");
				if (keys.includes("site_name") && (ask || placeholder(config.site_name))) {
					const keep = !placeholder(config.site_name) ? ` Enter keeps ${config.site_name}` : "";
					const n = await ui.input(`Site name (lowercase, e.g. ucmc)${keep}`, "");
					if (n === undefined || (!n.trim() && !keep)) return stop();
					if (n.trim()) config.site_name = n.trim().toLowerCase();
				}
				if (keys.includes("timezone") && (ask || placeholder(config.timezone))) {
					const zones = ["US/Eastern", "US/Central", "US/Mountain", "US/Arizona", "US/Pacific", "US/Alaska", "US/Hawaii", "Other (type it)"];
					let z = await ui.select(`Your hospital's timezone (template default: ${config.timezone ?? "none"})`, zones);
					if (z?.startsWith("Other")) z = await ui.input("IANA timezone, e.g. America/Chicago", "");
					if (!z) return stop();
					config.timezone = z;
				}
				const tables = resolve(project, String(config.tables_path));
				if (tpl?.endsWith(".json") || !tpl) {
					mkdirSync(dirname(join(project, cfgRel)), { recursive: true });
					writeFileSync(join(project, cfgRel), JSON.stringify(config, null, 4) + "\n");
				}

				step("✓", "config", `${cfgRel}${config.site_name ? ` · ${config.site_name}` : ""}${config.timezone ? ` · ${config.timezone}` : ""}`, [`tables: ${config.tables_path} (${found.length} ${fmts})`]);
				// 4. What the tables have, file by file (polars, counts only).
				ctx.ui.notify("Checking your tables…", "info");
				doing("checking the tables");
				const c = await py("check.py", join(dir, "scope.json"), tables, ...(config.timezone ? [String(config.timezone)] : []));
				c.__save();
				const checked = Object.entries(c.tables as Record<string, any>).map(([t, r]) => {
						const req = s.tables[t].required ? "" : " (optional)";
						if (!r.file) return `✗ ${t}${req}: no clif_${t} file`;
						const bad = [...r.missing_columns.map((x: string) => `${x} missing`), ...r.all_null_columns.map((x: string) => `${x} all null`)];
						const cats = Object.values(r.categories as Record<string, { missing: string[] }>).reduce((n, v) => n + v.missing.length, 0);
						return `${bad.length ? "✗" : cats ? "~" : "✓"} ${t}${req}: ${r.file}, ${r.rows.toLocaleString()} rows${bad.length ? `; ${bad.join(", ")}` : ""}${cats ? `; ${cats} category value(s) with no rows` : ""}`;
					});
				ctx.ui.notify(checked.join("\n"), "info");
				const nBad = checked.filter((l) => l.startsWith("✗")).length, nWarn = checked.filter((l) => l.startsWith("~")).length;
				step(nBad ? "✗" : nWarn ? "~" : "✓", "check", `${checked.length} tables${nBad ? ` · ${nBad} ✗` : ""}${nWarn ? ` · ${nWarn} ~` : ""}`, checked);
				doing("reviewing gaps");
				scope = { project, tables, dir, steps: new Map(), nudges: 0 };

				// 5. Gaps: the user decides each one.
				const items: string[] = [...c.blockers, ...c.warnings, ...c.category_gaps];
				const decisions: string[] = [];
				const mode = items.length
					? await ui.select(`${items.length} gap(s) between the project and your tables`, ["Review each", "Proceed without all of them", "Stop"])
					: "none";
				if (!mode || mode === "Stop") return stop();
				for (const item of items) {
					if (mode === "Proceed without all of them") {
						decisions.push(`${item} -> proceed without`);
						continue;
					}
					const pick = await ui.select(item, ["Proceed without it", "It has another name at this site", "Stop"]);
					if (!pick || pick === "Stop") return stop();
					const alt = pick.startsWith("It has") ? await ui.input(`Name used at this site (${item.split(":")[0]})`, "") : "";
					decisions.push(`${item} -> ${alt ? `site calls it "${alt}"` : "proceed without"}`);
				}

				step(items.length ? "~" : "✓", "gaps", items.length ? `${items.length} decided` : "none", decisions);
				doing("choosing how to run");
				// 6. How to run: the agent plans from the README and code; the user picks how much to approve.
				const hints: string[] = s.readme_run_commands ?? [];
				const go = await ui.select(
					`The agent will plan and run the project${hints.length ? `. The README's run commands:\n${hints.map((c) => `  ${c}`).join("\n")}` : " (the README gives no run commands: it will read the code)"}`,
					["Approve each command", "Run unattended", "Stop"],
				);
				if (!go || go === "Stop") return stop();
				scope.unattended = go === "Run unattended";
				step("✓", "plan", scope.unattended ? "run unattended" : "approve each command", hints);
				rec.state = "agent";
				rec.now = undefined;
				step("▶", "agent", "plans and runs the project ↓");

				const peak = c.tables.hospitalization?.admission_peak_local_hour;
				pi.sendUserMessage(
					`/run ${project}${notes ? ` (${notes})` : ""}
Config: ${cfgRel} (${Object.entries(config).filter(([k]) => !k.startsWith("_")).map(([k, v]) => `${k}=${v}`).join(", ")}).
Gaps the user accepted:${decisions.length ? "\n- " + decisions.join("\n- ") : " none"}
Timestamps tz-aware: ${c.timestamps_tz_aware.join("/") || "unknown"}${peak !== undefined && peak !== null ? `; admissions peak at ${peak}:00 local (${peak >= 7 && peak <= 23 ? "plausible" : "suspicious: timezone may be wrong"})` : ""}.

Project: environment file ${s.env ?? "none found"}; entry points ${s.entry_points.join(", ") || "none found"}.
README run commands:${hints.length ? "\n" + hints.map((c) => `  ${c}`).join("\n") : " none"}
Plan the run from the README and code (a README may list alternatives, e.g. one pipeline script or its steps one by one: pick one). Usually: set up the environment, then run the pipeline. Say your plan in a short numbered list (no code blocks), then call the bash tool with the first command in the same reply, one command per bash call. A command written in a \`\`\` block does not run, only a bash tool call does: report only output a tool call returned. Commands are logged for you in ${dir}.

If a command fails, a "CLIF diagnosis" follows its output: class (data, code, environment), who fixes it, cause, evidence, suggested fixes and an incident report. Use it to explain the failure in 1-2 lines. For data/site config problems ask the user (question tool) which fix to apply, starting from the suggested fixes; change only what they pick, then rerun. For code problems don't patch the project: it is for the project owner. For environment problems check locally and say what is needed. End with the incident report path so the site can share it. The report is appended, never overwritten: each failure adds an attempt with the changes made since the previous one (your edits and the user's), so say which attempt it is. Never edit incident.md yourself.
No PHI in anything meant to leave this site (incident report, messages for the project owner, issue text): no hospitalization_id, patient_id or other identifiers, MRNs, names, addresses, phone numbers, emails, dates finer than the year, ages over 89, note text or row-level values. Use aggregates only: counts, min/max years, column names, category values. Do not quote log lines that show rows or IDs.
When all pass: say where the outputs are, which are aggregate (shareable) and which stay on site. Never print patient rows.`,
					ctx.isIdle() ? undefined : { deliverAs: "followUp" },
				);
			} catch (err) {
				stop(`/run failed: ${(err as Error).message}`, "✗");
			}
		},
	});
}
