// /nerd: right-hand panel (1/4 width), open by default. One bullet per turn of the current conversation
// branch; under each, that turn's thinking and tool calls. Click a bullet or a thinking line to open/close it.
// While the panel is open the chat shows no thinking (it lives here); tool calls and output stay in the chat. /nerd closes it and that is remembered.
// Layout plumbing lives in cli.mjs (globalThis.__clifSidePanel).
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const g = globalThis as unknown as {
	__clifSidePanel?: (parts: { top: Part; body: Part } | null) => boolean;
	__clifNet?: Map<string, number>;
};
const HOME = process.env.CLIF_HOME ?? join(homedir(), ".clif");
const CLOSED = join(HOME, "nerd-closed"); // exists = the user closed the panel with /nerd
const DIM = "\x1b[2m", RED = "\x1b[38;2;193;18;31m", GREEN = "\x1b[32m", YELLOW = "\x1b[33m", WHITE = "\x1b[38;2;200;200;200m", BOLD = "\x1b[1m", R = "\x1b[0m";
// ponytail: keyword match on bash commands the agent wrote; during /run the guardrail (run.ts) blocks them.
const NET = /\b(curl|wget|https?:\/\/|pip3? install|uv (pip|add)|npm (i|install)|git (clone|push|pull|fetch)|ssh|scp|nc)\b/;

type Click = { type: string; button: string; y: number };
type Part = { render(w: number): string[]; invalidate(): void; handleMouse?(e: Click): { handled: true } | undefined };
type Block = { type: string; text?: string; thinking?: string; name?: string; id?: string; arguments?: Record<string, unknown> };
type Msg = { role: string; content: string | Block[]; toolCallId?: string; isError?: boolean; timestamp?: number };
type Tool = { id?: string; name: string; args: string; full: string[] };
type Turn = { prompt: string; start?: number; end?: number; steps: ({ thought: string } | { tool: Tool })[]; words: number };

const textOf = (m: Msg) => (typeof m.content === "string" ? m.content : m.content.filter((b) => b.type === "text").map((b) => b.text).join(" "));
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().replaceAll(homedir(), "~");
const argSummary = (a: Record<string, unknown> = {}) => oneLine(String(a.command ?? a.question ?? a.path ?? a.pattern ?? JSON.stringify(a)));
// Everything the tool was given, for the expanded row: a bash command verbatim, a question with its options.
const argFull = (a: Record<string, unknown> = {}): string[] => {
	if (typeof a.command === "string") return a.command.replaceAll(homedir(), "~").split("\n");
	if (typeof a.question === "string")
		return [a.question, ...((a.options as { label?: string }[] | undefined) ?? []).map((o, i) => `${i + 1}. ${o.label ?? JSON.stringify(o)}`)];
	return JSON.stringify(a, null, 1).replaceAll(homedir(), "~").split("\n");
};
// Rounded capsule: ◖ label ◗ on a solid background (half-circle glyphs are 1 column in every font).
const rgb = (c: number[]) => c.join(";");
const capsule = (label: string, c: number[]) =>
	`\x1b[38;2;${rgb(c)}m◖\x1b[48;2;${rgb(c)}m\x1b[38;2;255;255;255m\x1b[1m${label}\x1b[0m\x1b[38;2;${rgb(c)}m◗\x1b[0m`;
const C = { think: [88, 88, 104], ok: [34, 120, 70], fail: [193, 18, 31], run: [170, 115, 20], done: [60, 90, 140] };
const secs = (ms: number) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : ms < 120_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`);

export function turns(msgs: Msg[]): Turn[] {
	const out: Turn[] = [];
	for (const m of msgs) {
		if (m.role === "user") {
			out.push({ prompt: oneLine(textOf(m)), start: m.timestamp, steps: [], words: 0 });
			continue;
		}
		const t = out.at(-1);
		if (!t) continue;
		if (m.timestamp) t.end = m.timestamp;
		if (m.role !== "assistant" || typeof m.content === "string") continue;
		for (const b of m.content) {
			if (b.type === "thinking" && b.thinking?.trim()) t.steps.push({ thought: b.thinking.trim() });
			if (b.type === "toolCall" && b.name) t.steps.push({ tool: { id: b.id, name: b.name, args: argSummary(b.arguments), full: argFull(b.arguments) } });
			if (b.type === "text" && b.text) t.words += b.text.split(/\s+/).filter(Boolean).length;
		}
	}
	return out;
}

export default function (pi: ExtensionAPI) {
	let ctx: ExtensionContext | undefined;
	let open = false;
	let live: Msg | undefined; // assistant message still streaming
	const durations = new Map<string, number>();
	const toggled = new Set<string>(); // keys whose open/closed state the user flipped from the default
	let rowKeys: (string | undefined)[] = []; // body row -> key it toggles, from the last render

	function branchMsgs(): Msg[] {
		const msgs = ctx!.sessionManager.getBranch().flatMap((e) => (e.type === "message" ? [(e as unknown as { message: Msg }).message] : []));
		if (live && msgs.at(-1) !== live) msgs.push(live);
		return msgs;
	}

	// Fixed header: title, counters, rule.
	function header(width: number): string[] {
		if (!ctx) return [];
		const tools = new Map<string, number>();
		let net = 0;
		for (const m of branchMsgs())
			if (m.role === "assistant" && typeof m.content !== "string")
				for (const b of m.content)
					if (b.type === "toolCall" && b.name) {
						tools.set(b.name, (tools.get(b.name) ?? 0) + 1);
						if (b.name === "bash" && NET.test(String(b.arguments?.command ?? ""))) net++;
					}
		let local = 0;
		const remote: string[] = [];
		for (const [h, c] of g.__clifNet ?? []) /^(127\.|localhost|\[::1\])/.test(h) ? (local += c) : remote.push(`${h}×${c}`);
		const title = `${RED}${BOLD}nerd${R}`;
		const hint = `${DIM}/nerd hides${R}`;
		const sep = `${R}${DIM} · `;
		const stats = [
			[...tools].map(([n, c]) => `${n}×${c}`).join(" ") || "no tools",
			`🔒 local×${local}`,
			...(remote.length ? [`${RED}${remote.join(" ")}${R}${DIM}`] : []),
			net ? `${RED}net ${net}${R}${DIM}` : "net 0",
		].join(sep);
		return [
			title + " ".repeat(Math.max(1, width - visibleWidth(title) - visibleWidth(hint))) + hint,
			truncateToWidth(DIM + stats + R, width),
			RED + "━".repeat(width) + R,
		];
	}

	// Scrolling body: one bullet per turn; the latest turn is open, older ones fold to a summary line.
	function body(width: number): string[] {
		if (!ctx) return [];
		const msgs = branchMsgs();
		const results = new Map<string, boolean>();
		for (const m of msgs) if (m.role === "toolResult" && m.toolCallId) results.set(m.toolCallId, !m.isError);
		const all = turns(msgs);
		const out: string[] = [];
		const keys: (string | undefined)[] = [];
		const push = (l: string, key?: string) => void (out.push(truncateToWidth(l, width)), keys.push(key));
		const isOpen = (key: string, byDefault: boolean) => byDefault !== toggled.has(key);
		if (!all.length) push(`${DIM}Each message you send shows up here with its thinking and tools.${R}`);

		all.forEach((t, ti) => {
			const last = ti === all.length - 1;
			const running = last && !ctx!.isIdle();
			const tkey = `t${ti}`;
			const tOpen = isOpen(tkey, last);
			const thoughts = t.steps.filter((s) => "thought" in s).length;
			const calls = t.steps.flatMap((s) => ("tool" in s ? [s.tool] : []));
			const failed = calls.some((c) => c.id && results.get(c.id) === false);
			const dot = running ? `${YELLOW}◉${R}` : failed ? `${RED}●${R}` : `${GREEN}●${R}`;
			const time = t.start && t.end && !running ? `${DIM} ${secs(t.end - t.start)}${R}` : "";
			const fold = tOpen ? "" : `${DIM}${thoughts ? ` 💭${thoughts}` : ""}${calls.length ? ` ⚙${calls.length}` : ""}${R}`;
			const tail = fold + time;
			if (ti) push(`${WHITE}${"─".repeat(width)}${R}`);
			push(`${dot} ${BOLD}${truncateToWidth(t.prompt, Math.max(8, width - 2 - visibleWidth(tail)), "…")}${R}${tail}`, tkey);
			if (!tOpen) return;

			// One capsule per step; click a thinking or tool row to see all of it.
			const rows: { l: string; key?: string; detail?: string[] }[] = [];
			t.steps.forEach((s, si) => {
				const key = `${tkey}:${si}`;
				const o = isOpen(key, false);
				const arrow = o ? "▾" : "▸";
				if ("thought" in s) {
					const ls = s.thought.split("\n").filter((l) => l.trim());
					rows.push({ l: `${capsule(`${arrow} thinking`, C.think)} ${o ? `${ls.length} lines` : oneLine(s.thought)}`, key, detail: o ? ls : undefined });
				} else {
					const ok = s.tool.id ? results.get(s.tool.id) : undefined;
					const ms = s.tool.id ? durations.get(s.tool.id) : undefined;
					const [mark, c] = ok === undefined ? ["…", C.run] : ok ? ["✓", C.ok] : ["✗", C.fail];
					const label = `${arrow} ${mark} ${s.tool.name}${ms === undefined ? "" : ` ${secs(ms)}`}`;
					rows.push({ l: `${capsule(label, c)} ${o ? "" : s.tool.args}`, key, detail: o ? s.tool.full : undefined });
				}
			});
			if (running) rows.push({ l: capsule(`… ${calls.length || thoughts ? "working" : "thinking"}`, C.run) });
			else if (t.words) rows.push({ l: `${capsule("↳ answered", C.done)} ${t.words} word${t.words === 1 ? "" : "s"}` });
			rows.forEach((r, ri) => {
				const end = ri === rows.length - 1;
				push(`${WHITE}${end ? "╰─" : "├─"}${R}${r.l}`, r.key);
				for (const l of r.detail ?? [])
					for (const w of wrapTextWithAnsi(l, Math.max(4, width - 5))) push(`${WHITE}${end ? "  " : "│ "} ┃${R} ${w}`, r.key);
			});
		});
		rowKeys = keys;
		return out;
	}

	const panel = {
		top: { render: header, invalidate() {} },
		body: {
			render: body,
			invalidate() {},
			// y is the row in the body content (pi-tui offsets it by the scroll position).
			handleMouse(e: Click) {
				const key = e.type === "click" && e.button === "left" ? rowKeys[e.y] : undefined;
				if (!key) return undefined;
				toggled.has(key) ? toggled.delete(key) : toggled.add(key);
				return { handled: true as const };
			},
		},
	};

	const show = (on: boolean) => {
		open = on ? !!g.__clifSidePanel?.(panel) : (g.__clifSidePanel?.(null), false);
		return open;
	};

	pi.on("session_start", (e, c) => {
		ctx = c;
		toggled.clear(); // new/switched session: turn indices now mean different turns
		if (e.reason === "startup" && c.hasUI && !existsSync(CLOSED)) show(true);
	});
	pi.on("message_update", (e) => void (live = e.message as unknown as Msg));
	pi.on("message_end", () => void (live = undefined));
	pi.on("tool_execution_end", (e) => void (e.durationMs !== undefined && durations.set(e.toolCallId, Math.round(e.durationMs))));

	pi.registerCommand("nerd", {
		description: "Show/hide the trace panel: each turn's thinking and tool calls",
		handler: async (_args, c) => {
			ctx = c;
			if (open) {
				show(false);
				mkdirSync(HOME, { recursive: true });
				writeFileSync(CLOSED, "");
				return c.ui.notify("Trace panel hidden, and stays hidden next time. /nerd brings it back.", "info");
			}
			rmSync(CLOSED, { force: true });
			if (!show(true)) c.ui.notify('/nerd needs fullscreen mode (settings: tuiMode "fullscreen").', "error");
		},
	});
}
