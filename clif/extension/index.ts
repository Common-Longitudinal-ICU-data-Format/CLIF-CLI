// CLIF CLI: runs MedGemma 2 on a local server and makes it Pi's only model.
// PHI never leaves the machine: one provider, guarded against model switches.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Markdown, truncateToWidth } from "@earendil-works/pi-tui";
import { repeatCut } from "./loop.ts";
import type { PetView } from "./pet.ts";

const PROVIDER = "clif-local";
const HOME = process.env.CLIF_HOME ?? join(homedir(), ".clif");
const CONFIG = join(HOME, "config.json");
const VENV_BIN = join(HOME, "venv", "bin");
const RAM_GB = Math.round(totalmem() / 2 ** 30);
const IS_MAC = process.platform === "darwin" && process.arch === "arm64";
const PI_VERSION = JSON.parse(
	readFileSync(join(HOME, "lib", "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), "utf8"),
).version;
const RED = "\x1b[38;2;193;18;31m"; // CLIF brand red, as in pet.ts
const BOLD = "\x1b[1m";

// Big "CLIF CLI" banner (ANSI Shadow letters): CLIF in red, CLI in white, outlines dimmer.
const GLYPHS: Record<string, string[]> = {
	C: [" ██████╗", "██╔════╝", "██║     ", "██║     ", "╚██████╗", " ╚═════╝"],
	L: ["██╗     ", "██║     ", "██║     ", "██║     ", "███████╗", "╚══════╝"],
	I: ["██╗", "██║", "██║", "██║", "██║", "╚═╝"],
	F: ["███████╗", "██╔════╝", "█████╗  ", "██╔══╝  ", "██║     ", "╚═╝     "],
	" ": ["  ", "  ", "  ", "  ", "  ", "  "],
};
const banner = (word: string, solid: string, edge: string) =>
	GLYPHS.C!.map((_, y) =>
		[...word].map((ch) => GLYPHS[ch]![y]!.replace(/█+/g, (m) => `${solid}${m}`).replace(/[╗╔╝╚═║]+/g, (m) => `${edge}${m}`)).join(""),
	);
const BIG_TITLE = banner("CLIF", RED, "\x1b[38;2;110;10;18m").map(
	(l, y) => `${l}${banner(" CLI", "\x1b[38;2;245;245;245m", "\x1b[38;2;120;120;120m")[y]}\x1b[0m`,
);
const BIG_W = 48;

type Preset = {
	id: string;
	label: string;
	expect: string; // shown to the user in /llm-run-config
	minRamGb: number;
	pull: string; // `clif pull ...` args
	model: string;
	port: number;
	cmd: () => string[];
	ready: () => boolean;
	sampler: (thinking: boolean) => Record<string, number>; // the model maker's recommended sampling
};

// Context Pi may fill. MLX on Apple's GPU runs MedGemma 2's full 128k: most layers attend to a short window,
// so the KV cache stays ~2 GB at 128k on E4B. Unknown custom servers get 32k. cli.mjs compacts at 40% of these.
const PRESET_CONTEXT = 131072;
const CUSTOM_CONTEXT = 32768;

const mlxDir = (size: string) => join(HOME, "models", `mlx-medgemma-2-${size}-4bit`);
// mlx_lm turns thinking on for any model with think tokens unless told otherwise; MedGemma then
// deliberates at length and fumbles the "<channel|>" close (repeated answers). Off = the no-think prefill applies.
const NO_THINK = ["--chat-template-args", JSON.stringify({ enable_thinking: false })];
// MLX decodes greedily when no sampler is sent, which makes MedGemma loop ("The count is 3. I will use that." x N).
const GEMMA_SAMPLER = () => ({ temperature: 1.0, top_p: 0.95, top_k: 64 });
// Qwen4 needs oMLX (mlx-lm has no qwen4_moe yet). Weights are pulled without the repo's Python files (no remote code).
const OMLX = join(HOME, "omlx", "bin", "omlx");
const OMLX_MODELS = join(HOME, "omlx-models");
const QWEN4 = "qwen4-35b-a3b-4bit";
// Every managed server runs in a macOS sandbox that allows loopback only (sandbox/loopback-only.sb).
const SANDBOX = ["/usr/bin/sandbox-exec", "-f", join(process.env.CLIF_APP ?? join(HOME, "app"), "sandbox", "loopback-only.sb")];

// Frozen Mac configs: MLX only, so inference always runs on the Apple GPU (Metal). Numbers measured on a MacBook Air M4 16 GB, AC power (bench/RESULTS.md).
const MAC_PRESETS: Preset[] = [
	{
		id: "mlx-26b",
		label: "MedGemma 2 26B-A4B · MLX (most capable)",
		expect: "larger MoE model, ~15 GB RAM in 4-bit; needs 24 GB+ (not benchmarked yet)",
		minRamGb: 24,
		pull: "26b mlx",
		model: "default_model",
		port: 18081,
		cmd: () => [join(VENV_BIN, "mlx_lm.server"), "--model", mlxDir("26b"), "--host", "127.0.0.1", "--port", "18081", ...NO_THINK],
		ready: () => existsSync(join(mlxDir("26b"), "config.json")),
		sampler: GEMMA_SAMPLER,
	},
	{
		id: "omlx-qwen4",
		label: "Qwen4 35B-A3B · oMLX (general model, not medical)",
		expect: "~81 tok/s output, ~2,500 tok/s input, 24 GB measured on M5 Pro; needs 48 GB+ (bench/RESULTS.md)",
		minRamGb: 48,
		pull: "qwen4 omlx",
		model: QWEN4,
		port: 18082,
		// --no-cache: no prompt cache on disk (it would hold PHI); --headless: no menu bar app, no auto-update.
		cmd: () => [OMLX, "serve", "--model-dir", OMLX_MODELS, "--host", "127.0.0.1", "--port", "18082", "--base-path", join(HOME, "omlx-data"), "--no-cache", "--headless"],
		ready: () => existsSync(OMLX) && existsSync(join(OMLX_MODELS, QWEN4, "config.json")),
		// Qwen's recommended sets; presence_penalty 1.5 also curbs the repeat loops in non-thinking mode.
		sampler: (thinking) =>
			thinking ? { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0 } : { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5 },
	},
	{
		id: "mlx-e4b",
		label: "MedGemma 2 E4B · MLX (fastest)",
		expect: "~33 tok/s output, ~550 tok/s input, ~2 s per tool step, ~5 GB RAM",
		minRamGb: 16,
		pull: "e4b mlx",
		model: "default_model",
		port: 18080,
		cmd: () => [join(VENV_BIN, "mlx_lm.server"), "--model", mlxDir("e4b"), "--host", "127.0.0.1", "--port", "18080", ...NO_THINK],
		ready: () => existsSync(join(mlxDir("e4b"), "config.json")),
		sampler: GEMMA_SAMPLER,
	},
];

type Config = { preset?: string; custom?: { baseUrl: string; model: string } };

const loadConfig = (): Config => (existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : {});
const saveConfig = (c: Config) => {
	mkdirSync(HOME, { recursive: true });
	writeFileSync(CONFIG, JSON.stringify(c, null, 2));
};

const isLoopback = (url: string) => ["localhost", "127.0.0.1", "[::1]", "::1"].includes(new URL(url).hostname);

// The server is shared by every clif window using it and stops when the last one is gone, however it went
// (quit, terminal closed, crash, kill -9). Each window drops an empty file named after its pid in
// ~/.clif/run/<port>/; the lifeline wrapper (detached, so closing the terminal does not take it down)
// checks those pids every 2 s and stops the server when none is alive. `clif close` SIGTERMs the lifeline.
// ponytail: liveness is kill(pid, 0), so a reused pid keeps the server up until that process exits.
const LIFELINE = `import glob, os, signal, subprocess, sys, time
d = sys.argv[1]
me = os.path.join(d, f"lifeline.{os.getpid()}")
open(me, "w").close()
p = subprocess.Popen(sys.argv[2:], stdin=subprocess.DEVNULL)
stop = lambda *_: p.poll() is None and p.terminate()
signal.signal(signal.SIGTERM, stop)
def alive(f):
    try: os.kill(int(os.path.basename(f)), 0)
    except ProcessLookupError: os.remove(f); return False
    except (PermissionError, ValueError): pass
    return True
while p.poll() is None:
    time.sleep(2)
    if not [f for f in glob.glob(os.path.join(d, "[0-9]*")) if alive(f)]: stop()
os.remove(me)
sys.exit(p.wait())`;

const RUN = join(HOME, "run");
let joined: string | undefined; // this window's pid file in the run dir of the server it uses
const joinServer = (port: number) => {
	leaveServer();
	mkdirSync(join(RUN, String(port)), { recursive: true });
	writeFileSync((joined = join(RUN, String(port), String(process.pid))), "");
};
const leaveServer = () => {
	if (joined) rmSync(joined, { force: true });
	joined = undefined;
};
process.on("exit", leaveServer);

async function up(baseUrl: string): Promise<boolean> {
	try {
		return (await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(1000) })).ok;
	} catch {
		return false;
	}
}

async function startServer(p: Preset, ctx: ExtensionContext): Promise<string> {
	const baseUrl = `http://127.0.0.1:${p.port}/v1`;
	joinServer(p.port); // before spawning, so the lifeline never sees zero windows
	if (await up(baseUrl)) return baseUrl; // already running (e.g. another clif window)
	mkdirSync(join(HOME, "logs"), { recursive: true });
	const log = openSync(join(HOME, "logs", `${p.id}.log`), "a");
	const [bin, ...args] = p.cmd();
	const server = spawn(join(VENV_BIN, "python"), ["-I", "-c", LIFELINE, join(RUN, String(p.port)), ...SANDBOX, bin, ...args], {
		stdio: ["ignore", log, log],
		env: { ...process.env, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1" },
		detached: true,
	});
	server.unref();
	ctx.ui.setStatus("clif", `starting ${p.label}…`);
	for (let i = 0; i < 180; i++) {
		if (server.exitCode !== null) break;
		if (await up(baseUrl)) return baseUrl;
		await new Promise((r) => setTimeout(r, 1000));
	}
	if (await up(baseUrl)) return baseUrl; // lost a start race with another window: theirs is up
	throw new Error(`Local model server failed to start; see ${join(HOME, "logs", `${p.id}.log`)}`);
}

type Resolved = { preset?: Preset; baseUrl: string; model: string; label: string; context: number };

function resolve(cfg: Config): Resolved | undefined {
	const preset = IS_MAC ? MAC_PRESETS.find((p) => p.id === cfg.preset) : undefined;
	if (preset)
		return {
			preset,
			baseUrl: `http://127.0.0.1:${preset.port}/v1`,
			model: preset.model,
			label: preset.label,
			context: PRESET_CONTEXT,
		};
	if (cfg.custom) return { ...cfg.custom, label: `${cfg.custom.model} @ ${cfg.custom.baseUrl}`, context: CUSTOM_CONTEXT };
}

function initialConfig(): Config {
	const cfg = loadConfig();
	if (!cfg.custom && IS_MAC && !MAC_PRESETS.some((p) => p.id === cfg.preset)) {
		// First run, or a removed config (LiteRT): the most capable downloaded model this Mac can hold.
		cfg.preset = MAC_PRESETS.find((p) => RAM_GB >= p.minRamGb && p.ready())?.id;
	}
	return cfg;
}

// Pi draws "### Title" with its hashes still showing (only # and ## become plain bold text):
// draw ### and deeper like ##. The flag stops a reload from wrapping the method twice.
type Heading = { type: string; depth?: number };
const md = Markdown.prototype as unknown as Record<string, unknown> & {
	renderToken: (token: Heading, ...rest: unknown[]) => string[];
};
if (!md.clifHeadings) {
	const renderToken = md.renderToken;
	md.renderToken = function (this: unknown, token: Heading, ...rest: unknown[]) {
		const flat = token.type === "heading" && (token.depth ?? 0) > 2 ? { ...token, depth: 2 } : token;
		return renderToken.call(this, flat, ...rest);
	};
	md.clifHeadings = true;
}

export default function (pi: ExtensionAPI) {
	let active: Resolved | undefined;
	let petRender: (() => PetView | undefined) | undefined; // set by pet.ts over the event bus
	pi.events.on("clif:pet", (r) => {
		petRender = r as typeof petRender;
	});

	const register = (r: Resolved) =>
		pi.registerProvider(PROVIDER, {
			name: "CLIF local",
			baseUrl: r.baseUrl,
			apiKey: "local",
			api: "openai-completions",
			models: [
				{
					id: r.model,
					name: r.label,
					// Thinking is on/off only: shift+tab or /thinking toggles it; Pi sends chat_template_kwargs.enable_thinking.
					reasoning: true,
					thinkingLevelMap: { minimal: null, low: null, medium: null },
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: r.context,
					maxTokens: 4096,
					compat: {
						maxTokensField: "max_completion_tokens",
						supportsStore: false,
						supportsDeveloperRole: false,
						supportsReasoningEffort: false,
						thinkingFormat: "chat-template",
						chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
					},
				},
			],
		});

	// Start the server (if managed) and select the model.
	async function activate(r: Resolved, ctx: ExtensionContext) {
		leaveServer(); // a config switch: the old server stops if no other window uses it
		if (r.preset) {
			if (!r.preset.ready()) throw new Error(`Model not downloaded. Quit and run: clif pull ${r.preset.pull}`);
			await startServer(r.preset, ctx);
		}
		register(r);
		active = r;
		const m = ctx.modelRegistry.find(PROVIDER, r.model);
		if (!m) throw new Error("Failed to register local model");
		// setModel resets thinking to the saved default; keep the user's toggle (and --thinking) across switches.
		const thinking = pi.getThinkingLevel();
		await pi.setModel(m);
		pi.setThinkingLevel(thinking);
		ctx.ui.setStatus("clif", `🔒 local · ${r.label}`);
	}

	// Register at load so Pi sees the model before startup; the server starts in session_start.
	const boot = resolve(initialConfig());
	if (boot) register(boot);

	async function chooseRunConfig(ctx: ExtensionContext) {
		const cfg = loadConfig();
		const options: { text: string; apply: () => Promise<Config | undefined> }[] = [];
		if (IS_MAC) {
			for (const p of MAC_PRESETS) {
				const blocked =
					RAM_GB < p.minRamGb
						? ` [needs ${p.minRamGb} GB RAM, this Mac has ${RAM_GB}]`
						: p.ready()
							? ""
							: ` [not downloaded: clif pull ${p.pull}]`;
				const current = cfg.preset === p.id ? " ✓" : "";
				options.push({
					text: `${p.label}${current} — ${p.expect}${blocked}`,
					apply: async () => (blocked ? (ctx.ui.notify(blocked.trim(), "warning"), undefined) : { preset: p.id }),
				});
			}
		}
		options.push({
			text: `Custom OpenAI-compatible server${cfg.custom ? ` ✓ (${cfg.custom.baseUrl})` : ""} — vLLM, SGLang, llama.cpp, Ollama…`,
			apply: async () => {
				const baseUrl = (await ctx.ui.input("Base URL", cfg.custom?.baseUrl ?? "http://127.0.0.1:8000/v1"))?.trim();
				if (!baseUrl) return undefined;
				if (!isLoopback(baseUrl)) {
					const ok = await ctx.ui.confirm(
						"Endpoint is not on this machine",
						`${baseUrl} is remote. Patient data will be sent there. Only continue if it is inside your covered (HIPAA) environment.`,
					);
					if (!ok) return undefined;
				}
				const model = (await ctx.ui.input("Model id", cfg.custom?.model ?? ""))?.trim();
				return model ? { custom: { baseUrl: baseUrl.replace(/\/$/, ""), model } } : undefined;
			},
		});
		const picked = await ctx.ui.select(
			`LLM run config (${IS_MAC ? "macOS" : process.platform}, ${RAM_GB} GB RAM)`,
			options.map((o) => o.text),
		);
		const next = await options.find((o) => o.text === picked)?.apply();
		if (!next) return;
		saveConfig(next);
		await activate(resolve(next)!, ctx);
		ctx.ui.notify(`Run config saved: ${picked?.split(" — ")[0]}`, "info");
	}

	pi.registerCommand("llm-run-config", {
		description: "Choose how MedGemma runs locally (MLX / custom server)",
		handler: async (_args, ctx) => {
			try {
				await chooseRunConfig(ctx);
			} catch (e) {
				ctx.ui.notify(String((e as Error).message ?? e), "error");
			}
		},
	});

	// The footer outlives sessions (/new, /resume, fork): read the current session's ctx, never the startup one,
	// which Pi invalidates on replacement (using it throws and crashes clif).
	let cur: ExtensionContext | undefined;
	pi.on("session_shutdown", () => void (cur = undefined));
	pi.on("session_start", async (event, ctx) => {
		cur = ctx;
		// Pi puts its own header and footer back on /new, /resume and fork: set ours on every session start.
		// Status line: run config | git branch | tokens in/out | context used. No clock.
		ctx.ui.setFooter((tui, theme, data) => {
			const unsub = data.onBranchChange(() => tui.requestRender());
			const k = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`);
			const sep = theme.fg("dim", " │ ");
			return {
				dispose: unsub,
				invalidate() {},
				render: (width: number) => {
					let input = 0;
					let output = 0;
					if (!cur) return [];
					for (const e of cur.sessionManager.getBranch())
						if (e.type === "message" && e.message.role === "assistant") {
							const u = e.message.usage; // MLX reuses its prompt cache: cached tokens are input too
							input += u.input + u.cacheRead + u.cacheWrite;
							output += e.message.usage.output;
						}
					const pct = cur.getContextUsage()?.percent;
					const ctxColor = pct == null || pct < 25 ? "success" : pct < 35 ? "warning" : "error";
					const branch = data.getGitBranch();
					// "🔒 local · <model> · <runtime>": green lock, accent model, muted runtime; "starting …" in yellow.
					const status = (k: string, v: string) => {
						if (k !== "clif") return v;
						if (!v.startsWith("🔒")) return theme.fg("warning", v);
						const [lock, model, ...rest] = v.split(" · ");
						return [theme.fg("success", lock), model && theme.bold(theme.fg("accent", model)), ...rest.map((r) => theme.fg("muted", r))]
							.filter(Boolean)
							.join(theme.fg("dim", " · "));
					};
					const tpsColor = !speed ? "dim" : speed.tps >= 20 ? "success" : speed.tps >= 8 ? "warning" : "error";
					const ttftColor = !speed ? "dim" : speed.ttft < 1.5 ? "success" : speed.ttft < 4 ? "warning" : "error";
					const parts = [
						...[...data.getExtensionStatuses()].map(([k, v]) => status(k, v)),
						...(branch ? [`${theme.fg("dim", "branch:")}${theme.fg("syntaxFunction", branch)}`] : []),
						`${theme.fg("dim", "in:")}${theme.fg("syntaxNumber", k(input))} ${theme.fg("dim", "out:")}${theme.fg("syntaxNumber", k(output))}`,
						`${theme.fg("dim", "ctx:")}${theme.fg(ctxColor, pct == null ? "–" : `${Math.round(pct)}%`)}`,
						`${theme.fg("dim", "tps:")}${theme.fg(tpsColor, speed ? `${Math.round(speed.tps)}` : "–")} ${theme.fg("dim", "ttft:")}${theme.fg(ttftColor, speed ? `${speed.ttft.toFixed(1)}s` : "–")}`,
					];
					return [
						truncateToWidth(parts.join(sep), width),
						truncateToWidth(theme.fg("dim", "note: the conversation is auto-compacted (summarized) each time context reaches 40%"), width),
					];
				},
			};
		});
		ctx.ui.setHeader((tui, theme) => {
			const timer = setInterval(() => petRender && tui.requestRender(), 500); // animates the dog
			return {
				render: (width: number) => {
					const tagline = theme.fg("dim", `local MedGemma for CLIF ICU data · powered by Pi v${PI_VERSION}`);
					const hints = theme.fg("dim", "esc interrupt · ctrl+c clear · ctrl+d or /exit quit · / commands · ! bash · /llm-run-config");
					const pet = width >= 60 ? petRender?.() : undefined;
					const dogW = pet ? 34 : 0;
					const big = width - dogW >= BIG_W;
					const block = [
						...(big ? BIG_TITLE : [`${RED}${BOLD}CLIF CLI\x1b[0m ${theme.fg("dim", "·")} ${tagline}`]),
						...(big ? [tagline] : []),
						hints,
						...(pet ? ["", pet.status] : []),
					];
					if (!pet) return block.map((l) => truncateToWidth(l, width));
					// Dog on the left, title block vertically centered beside it.
					const top = Math.max(0, Math.floor((pet.dog.length - block.length) / 2));
					return pet.dog.map((row, i) => truncateToWidth(`${row}  ${block[i - top] ?? ""}`, width));
				},
				invalidate() {},
				dispose: () => clearInterval(timer),
			};
		});
		if (event.reason !== "startup") {
			// /new, /resume and fork rebuild this extension: the server is still up, so only pick the config back up.
			// Without it, requests go out with no sampler (greedy MedGemma loops) and no server restart check.
			if (boot) (active = boot), ctx.ui.setStatus("clif", `🔒 local · ${boot.label}`);
			return;
		}
		try {
			if (!boot) throw new Error("No run config selected");
			await activate(boot, ctx);
		} catch (e) {
			ctx.ui.notify(`${(e as Error).message}. Use /llm-run-config.`, "warning");
		}
	});

	pi.registerCommand("exit", {
		description: "Quit CLIF CLI (the model server stops once no clif window uses it)",
		handler: async (_args, ctx) => ctx.shutdown(),
	});

	// Guard: nothing but the local provider may ever be selected.
	pi.on("model_select", async (event, ctx) => {
		if (event.model.provider === PROVIDER) return;
		ctx.ui.notify("CLIF CLI only runs local models (PHI). Use /llm-run-config.", "error");
		const m = active && ctx.modelRegistry.find(PROVIDER, active.model);
		if (m) await pi.setModel(m);
	});

	// With the no-think prefill, MedGemma (E4B especially) still writes a visible rationale, closes it with
	// "<channel|>", answers, then often re-closes and re-answers forever instead of emitting <turn|>
	// ("rationale<channel|>answer<channel|>rationale<channel|>..." until max tokens). A second "<channel|>"
	// in the text is that loop: stop the stream there and keep rationale + first answer.
	// MedGemma also loops without "<channel|>": the same paragraphs over and over until max tokens
	// ("The run file is … The outputs are …" x N). Stop there too and keep the text up to the first repeat.
	let cutLoop = false;
	let keep: { i: number; len: number } | undefined; // after a repeat cut: text block i keeps its first len chars
	pi.on("message_update", (event, ctx) => {
		const msg = event.message;
		if (cutLoop || msg.role !== "assistant" || !Array.isArray(msg.content)) return;
		const text = msg.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		if (text.split("<channel|>").length > 2) {
			cutLoop = true;
			return ctx.abort();
		}
		const ev = event.assistantMessageEvent;
		if (ev.type !== "text_delta") return;
		const block = msg.content[ev.contentIndex];
		const len = block?.type === "text" ? repeatCut(block.text, ev.delta.includes("\n")) : undefined;
		if (len === undefined) return;
		keep = { i: ev.contentIndex, len };
		cutLoop = true;
		ctx.abort();
	});

	// MLX parses a "<channel|>"-closed rationale as reasoning only in thinking mode; otherwise
	// it arrives as text. Normalize to a thinking block + answer.
	pi.on("message_end", (event) => {
		const msg = event.message;
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) return;
		const wasCut = cutLoop;
		const kept = keep;
		cutLoop = false;
		keep = undefined;
		dropped = msg.stopReason === "toolUse" && !msg.content.some((c) => c.type === "toolCall");
		const content = msg.content.flatMap((c, i) => {
			if (c.type === "text" && kept?.i === i) c = { ...c, text: c.text.slice(0, kept.len).trimEnd() };
			if (c.type !== "text" || !c.text.includes("<channel|>")) return [c];
			const [thought, text] = c.text.split("<channel|>").map((s) => s.trim());
			return [
				...(thought ? [{ type: "thinking" as const, thinking: thought }] : []),
				...(text ? [{ ...c, text }] : []),
			];
		});
		// The loop cut is ours, not the user's Esc: show it as a normal finished answer. The abort drops the server's
		// usage chunk; leave usage all-zero so Pi estimates the context (and when to compact) from the messages.
		return { message: { ...msg, content, ...(wasCut ? { stopReason: "stop" as const, errorMessage: undefined } : {}) } };
	});

	// MLX drops a tool call it cannot parse (server log: "Failed to parse tool call") but still reports
	// finish_reason tool_calls, so Pi gets a call-less toolUse reply and the run just stops. Ask the model to
	// redo the call, at most twice per user prompt.
	let dropped = false;
	let retries = 0;
	pi.on("input", () => void (retries = 0));
	pi.on("agent_end", () => {
		if (!dropped || retries >= 2) return;
		dropped = false;
		retries++;
		pi.sendMessage(
			{
				customType: "clif-retry",
				display: true,
				content:
					"Your last tool call was malformed and did not run. Make the call again with valid arguments. For long file content, write a shorter file or use edit.",
			},
			{ triggerTurn: true },
		);
	});

	// Pi's prompt introduces itself and points at Pi's docs: name CLIF instead, and drop the docs block
	// (also ~250 fewer tokens per turn for a small local model).
	pi.on("before_agent_start", (event) => ({
		systemPrompt: event.systemPrompt
			.replace("running inside pi, a coding agent harness.", "running inside CLIF CLI, a local-only coding agent for CLIF ICU data.")
			.replace(/<docs>[\s\S]*?<\/docs>\n*/, ""),
	}));

	// Send the model's recommended sampler (servers decode greedily without one, and greedy loops).
	// The server is gone (`clif close`, or it crashed): start it again.
	pi.on("before_provider_request", async (event, ctx) => {
		if (!active?.preset) return;
		if (!(await up(active.baseUrl))) await startServer(active.preset, ctx);
		return { ...active.preset.sampler(pi.getThinkingLevel() !== "off"), ...(event.payload as object) };
	});

	// Last reply's speed for the status line: TTFT = request -> first token, TPS = output / decode time.
	let reqAt = 0;
	let firstAt = 0;
	let speed: { tps: number; ttft: number } | undefined;
	pi.on("before_provider_request", () => {
		reqAt = performance.now();
		firstAt = 0;
	});
	pi.on("message_update", (event) => {
		const t = event.assistantMessageEvent.type;
		if (!firstAt && (t === "text_delta" || t === "thinking_delta")) firstAt = performance.now();
	});
	pi.on("message_end", (event) => {
		const msg = event.message;
		if (msg.role !== "assistant" || !firstAt || !msg.usage?.output || msg.stopReason === "aborted" || msg.stopReason === "error") return;
		speed = { tps: msg.usage.output / ((performance.now() - firstAt) / 1000), ttft: (firstAt - reqAt) / 1000 };
	});
}
