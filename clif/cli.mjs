// CLIF CLI entry: runs the pinned Pi library build with everything CLIF does not need removed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The one place Pi's version is pinned: deps/package.json (installed with npm ci from its lockfile).
const DEPS = join(dirname(fileURLToPath(import.meta.url)), "deps", "package.json");
export const PI_VERSION = JSON.parse(readFileSync(DEPS, "utf8")).dependencies["@earendil-works/pi-coding-agent"];
// Cloud sign-in, uploads, Pi's own changelog, and model pickers (/llm-run-config replaces them).
export const REMOVED_COMMANDS = ["share", "bug", "login", "logout", "changelog", "model", "scoped-models"];

const HOME = process.env.CLIF_HOME;
const PI = join(HOME, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
const version = JSON.parse(readFileSync(join(PI, "package.json"), "utf8")).version;
if (version !== PI_VERSION) {
	console.error(`clif: expected Pi ${PI_VERSION}, found ${version}. Reinstall CLIF CLI.`);
	process.exit(1);
}
const load = (p) => import(pathToFileURL(join(PI, "dist", p)).href);

const { setupCli } = await load("cli/setup.js");
const { main } = await load("main.js");
const { builtInExtensions } = await load("extensions/index.js");
const { BUILTIN_SLASH_COMMANDS } = await load("core/slash-commands.js");
const { InteractiveMode } = await load("modes/interactive/interactive-mode.js");

// Pi's built-in extensions: llama.cpp (can point at remote servers), MCP, codemode, tool-search.
builtInExtensions.length = 0;

// Drop removed commands from autocomplete, and refuse them if typed anyway.
for (let i = BUILTIN_SLASH_COMMANDS.length - 1; i >= 0; i--)
	if (REMOVED_COMMANDS.includes(BUILTIN_SLASH_COMMANDS[i].name)) BUILTIN_SLASH_COMMANDS.splice(i, 1);
const setupSubmit = InteractiveMode.prototype.setupEditorSubmitHandler;
InteractiveMode.prototype.setupEditorSubmitHandler = function () {
	setupSubmit.call(this);
	const submit = this.defaultEditor.onSubmit;
	this.defaultEditor.onSubmit = async (text) => {
		const cmd = text.trim().match(/^\/([\w-]+)/)?.[1];
		if (cmd && REMOVED_COMMANDS.includes(cmd)) {
			this.editor.setText("");
			this.showError(`/${cmd} is not available in CLIF CLI.`);
			return;
		}
		return submit(text);
	};
};

// /nerd side panel (extension/nerd.ts): wrap Pi's fullscreen layout as [chat 3 | panel 1].
// Built here so HStack/ScrollView are the same pi-tui instance Pi's layout engine uses.
const { HStack, VStack, ScrollView } = await import(pathToFileURL(join(HOME, "lib", "node_modules", "@earendil-works", "pi-tui", "dist", "index.js")).href);
let mode, panel;
// Rounded CLIF-red card around a component that fills its space (chat, conversation tree): ╭─ ◆ TITLE ── hint ─╮ │…│ ╰─╯.
// Only for grow entries: the side columns render full terminal height and the layout clips them.
const RED = "\x1b[38;2;193;18;31m", B = "\x1b[1m", DIM = "\x1b[2m", R0 = "\x1b[0m";
const fixed = (component, basis) => ({ component, basis, grow: 0, shrink: 0 });
const side = (s) => ({ render: () => Array(process.stdout.rows || 50).fill(RED + s + R0), invalidate() {} });
const frame = (child, title, hint = () => "") =>
	new VStack([
		fixed({
			render: (w) => {
				let h = hint();
				if (2 + [...title].length + 4 + [...h].length + 5 > w) h = ""; // narrow: keep the title and the corner
				const t = ` ◆ ${B}${title}${R0}${RED} `, tail = h ? ` ${DIM}${h}${R0}${RED} ─╮` : "╮";
				const fill = Math.max(1, w - 2 - [...title].length - 4 - (h ? [...h].length + 4 : 1));
				return [`${RED}╭─${t}${"─".repeat(fill)}${tail}${R0}`];
			},
			invalidate() {},
		}, 1),
		{ component: new HStack([fixed(side("│ "), 2), { component: child, basis: 0, grow: 1, minSize: 1 }, fixed(side(" │"), 2)]), basis: 0, grow: 1, minSize: 1 },
		fixed({ render: (w) => [`${RED}╰${"─".repeat(Math.max(0, w - 2))}╯${R0}`], invalidate() {} }, 1),
	]);
const relayout = () => {
	if (!mode) return true; // not mounted yet: mountInteractiveTui applies it
	if (!mode.fullscreenLayoutRoot || mode.renderer.mode !== "fullscreen") return false;
	let root = frame(mode.fullscreenLayoutRoot, "CLIF");
	if (panel) {
		root = new HStack([
			{ component: root, basis: 0, grow: 1, minSize: 20 },
			fixed({ render: () => [], invalidate() {} }, 1),
			{ component: panel, grow: 0, shrink: 0 },
		]);
		// pi-tui's grow split is sequential (grow 3:1 gives ~7:1), so size the panel to 1/4 of the terminal directly.
		Object.defineProperty(root.entries[2], "basis", { get: () => Math.floor((process.stdout.columns || 80) / 4) });
	}
	mode.renderer.setLayoutRoot(root);
	hideThinking();
	return true;
};
// Thinking lives in the panel while it is open: the chat shows none, not even the "Thinking..." label.
// Restored (not persisted) when it closes.
const hideThinking = () => {
	mode.hideThinkingBlock = panel ? true : mode.settingsManager.getHideThinkingBlock();
	mode.setHiddenThinkingLabel(panel ? "" : undefined);
	mode.updateThinkingBlockVisibility();
};
const mount = InteractiveMode.prototype.mountInteractiveTui;
InteractiveMode.prototype.mountInteractiveTui = function (tui, components) {
	mount.call(this, tui, components);
	mode = this;
	if (!relayout()) panel = undefined;
};
// Pi re-reads hideThinkingBlock from settings on reload/session switch; keep the panel's override.
const applySettings = InteractiveMode.prototype.applyRuntimeSettings;
InteractiveMode.prototype.applyRuntimeSettings = function (...args) {
	const r = applySettings.apply(this, args);
	if (mode === this && panel) hideThinking();
	return r;
};
// Extensions redraw through this (the STATE strip animates while the agent works).
globalThis.__clifRender = () => mode?.ui?.requestRender();
/** Show {top, state?, body} in the right panel: top stays put, body scrolls in the rest (null hides it). False when not in fullscreen mode. */
globalThis.__clifSidePanel = (parts) => {
	panel = parts
		? new VStack([
				{ component: parts.top, grow: 0, shrink: 0 },
				...(parts.state ? [{ component: parts.state, grow: 0, shrink: 0 }] : []),
				// contain: wheel over the trace scrolls only the trace, never the chat behind it.
				{
					component: frame(new ScrollView(parts.body, { follow: "end", scrollbar: "auto", overscroll: "contain" }), "CONVERSATION TREE", parts.hint),
					basis: 0,
					grow: 1,
					minSize: 5,
				},
			])
		: undefined;
	return relayout() || ((panel = undefined), false);
};
// Count every HTTP request this process makes, by host (model server calls included), and refuse any
// that is not loopback or the custom endpoint the user confirmed in /llm-run-config (~/.clif/config.json).
globalThis.__clifNet = new Map();
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
	const { host, hostname } = new URL(input instanceof Request ? input.url : String(input));
	globalThis.__clifNet.set(host, (globalThis.__clifNet.get(host) ?? 0) + 1);
	const custom = () => {
		try { return new URL(JSON.parse(readFileSync(join(HOME, "config.json"), "utf8")).custom.baseUrl).host; } catch { return undefined; }
	};
	if (!/^(127\.|localhost$|\[::1\]$)/.test(hostname) && host !== custom()) return Promise.reject(new Error(`clif: blocked non-local request to ${host}`));
	return realFetch(input, init);
};

// Startup shows only the CLIF header (extension/index.ts), not Pi's resource listing.
const settingsFile = join(HOME, "agent", "settings.json");
const settings = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, "utf8")) : {};
// Thinking starts off (speed); shift+tab or /thinking turns it on and Pi remembers the choice.
// Compaction starts at 40% of the window (Pi compacts at window - reserveTokens), so a small model never works
// with a near-full context. Windows match extension/index.ts: presets (MLX default_model, oMLX qwen4-35b-a3b-4bit) 128k,
// custom servers 32k. keepRecentTokens stays well under the trigger, or Pi would compact again every turn.
const COMPACT_AT = 0.4;
const reserve = (window) => Math.round(window * (1 - COMPACT_AT));
const wanted = {
	quietStartup: "header",
	defaultThinkingLevel: settings.defaultThinkingLevel ?? "off",
	compaction: {
		...settings.compaction,
		reserveTokens: reserve(32768),
		keepRecentTokens: 6000,
		modelOverrides: Object.fromEntries(
			["default_model", "qwen4-35b-a3b-4bit"].map((id) => [`clif-local/${id}`, { reserveTokens: reserve(131072), keepRecentTokens: 20000 }]),
		),
	},
};
if (Object.entries(wanted).some(([k, v]) => JSON.stringify(settings[k]) !== JSON.stringify(v))) {
	mkdirSync(join(HOME, "agent"), { recursive: true });
	writeFileSync(settingsFile, JSON.stringify({ ...settings, ...wanted }, null, 2));
}

setupCli();
await main(process.argv.slice(2));
