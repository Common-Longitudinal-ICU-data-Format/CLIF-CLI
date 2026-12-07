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
const DIM = "\x1b[2m", RED = "\x1b[38;2;193;18;31m", WHITE = "\x1b[38;2;200;200;200m", BOLD = "\x1b[1m", R = "\x1b[0m";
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
const fg = (c: number[]) => `\x1b[38;2;${c.join(";")}m`;
const C = { think: [140, 140, 160], ok: [60, 170, 100], fail: [220, 40, 50], run: [220, 160, 40], done: [90, 130, 200] };
// Filled/empty cells for a value out of max.
const bar = (v: number, max: number, n: number, on = "█", off = "░") => {
	const k = max > 0 ? Math.max(v > 0 ? 1 : 0, Math.round((v / max) * n)) : 0;
	return on.repeat(k) + DIM + off.repeat(n - k) + R;
};
const SPARK = "▁▂▃▄▅▆▇█";
const spark = (xs: number[]) => {
	const max = Math.max(...xs);
	return xs.map((x) => SPARK[Math.min(7, Math.floor((x / max) * 7.999))]).join("");
};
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

	// Fixed header: a red card with tool usage bars, network, and a sparkline of turn times.
	function header(width: number): string[] {
		if (!ctx) return [];
		const msgs = branchMsgs();
		const tools = new Map<string, number>();
		let net = 0;
		for (const m of msgs)
			if (m.role === "assistant" && typeof m.content !== "string")
				for (const b of m.content)
					if (b.type === "toolCall" && b.name) {
						tools.set(b.name, (tools.get(b.name) ?? 0) + 1);
						if (b.name === "bash" && NET.test(String(b.arguments?.command ?? ""))) net++;
					}
		let local = 0;
		const remote: string[] = [];
		for (const [h, c] of g.__clifNet ?? []) /^(127\.|localhost|\[::1\])/.test(h) ? (local += c) : remote.push(`${h}×${c}`);

		const inner = Math.max(4, width - 4);
		const box = (l: string) => {
			const t = truncateToWidth(l, inner, "…");
			return `${RED}│${R} ${t}${" ".repeat(Math.max(0, inner - visibleWidth(t)))} ${RED}│${R}`;
		};
		const title = ` ◆ ${BOLD}NERD${R}${RED} `, hint = ` ${DIM}/nerd hides${R}${RED} `;
		const fill = Math.max(1, width - 3 - visibleWidth(title) - visibleWidth(hint));
		const lines = [`${RED}╭─${title}${"─".repeat(fill)}${hint}╮${R}`];

		// ponytail: top 4 tools, rest folded into "+N more"
		const top = [...tools].sort((x, y) => y[1] - x[1]);
		const max = top[0]?.[1] ?? 0;
		const nameW = Math.min(8, Math.max(0, ...top.slice(0, 4).map(([n]) => n.length)));
		for (const [n, c] of top.slice(0, 4)) lines.push(box(`${WHITE}${n.slice(0, nameW).padEnd(nameW)}${R} ${fg(C.ok)}${bar(c, max, 10)} ${BOLD}${c}${R}`));
		if (top.length > 4) lines.push(box(`${DIM}+${top.length - 4} more${R}`));
		if (!top.length) lines.push(box(`${DIM}no tools yet${R}`));

		const sep = `${DIM} · ${R}`;
		lines.push(
			box(
				// Warnings first so a narrow panel never truncates them away.
				(net ? `${RED}${BOLD}⚠ net ${net}${R}${sep}` : "") +
					(remote.length ? `🌐 ${RED}${BOLD}remote ${remote.join(" ")}${R}` : `🌐 remote 0 ${fg(C.ok)}✓${R}`) +
					`${sep}🔒 local ${local}`,
			),
		);
		const times = turns(msgs).flatMap((t) => (t.start && t.end && t.end > t.start ? [t.end - t.start] : [])).slice(-12);
		if (times.length) lines.push(box(`${WHITE}turns${R} ${fg(C.done)}${spark(times)}${R} ${DIM}avg ${secs(times.reduce((x, y) => x + y) / times.length)}${R}`));
		lines.push(`${RED}╰${"─".repeat(Math.max(0, width - 2))}╯${R}`, "");
		return lines;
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
			const col = fg(running ? C.run : failed ? C.fail : C.ok);
			const dot = `${col}${running ? "◉" : tOpen ? "●" : "○"}${R}`;
			const time = t.start && t.end && !running ? `${DIM} ${secs(t.end - t.start)}${R}` : "";
			const fold = tOpen ? "" : `${DIM}${thoughts ? ` 💭${thoughts}` : ""}${calls.length ? ` ⚙${calls.length}` : ""}${R}`;
			const tail = fold + time;
			if (ti && tOpen) push("");
			const prompt = truncateToWidth(t.prompt, Math.max(8, width - 4 - visibleWidth(tail)), "…");
			const pad = " ".repeat(Math.max(1, width - 3 - visibleWidth(prompt) - visibleWidth(tail)));
			push(` ${dot} ${tOpen ? BOLD : DIM}${prompt}${R}${pad}${tail}`, tkey);
			if (!tOpen) return;
			push(` ${col}┃${R}`);
			// Tool bars are scaled to the slowest tool in this turn.
			const slowest = Math.max(0, ...calls.map((c) => (c.id && durations.get(c.id)) || 0));

			// One row per step; click a thinking or tool row to see all of it.
			const rows: { l: string; key?: string; detail?: string[] }[] = [];
			t.steps.forEach((s, si) => {
				const key = `${tkey}:${si}`;
				const o = isOpen(key, false);
				const arrow = `${DIM}${o ? "▾" : "▸"}${R}`;
				if ("thought" in s) {
					const ls = s.thought.split("\n").filter((l) => l.trim());
					rows.push({ l: `${arrow} 💭 ${fg(C.think)}thinking${R}  ${DIM}${o ? `${ls.length} lines` : oneLine(s.thought)}${R}`, key, detail: o ? ls : undefined });
				} else {
					const ok = s.tool.id ? results.get(s.tool.id) : undefined;
					const ms = s.tool.id ? durations.get(s.tool.id) : undefined;
					const [mark, c] = ok === undefined ? ["⋯", C.run] : ok ? ["✓", C.ok] : ["✗", C.fail];
					const timing = ms === undefined ? "" : ` ${fg(c)}${bar(ms, slowest, 6, "▓")} ${DIM}${secs(ms).padStart(4)}${R}`;
					rows.push({ l: `${arrow} ${fg(c)}${mark} ${BOLD}${s.tool.name}${R}${timing}  ${o ? "" : DIM + s.tool.args + R}`, key, detail: o ? s.tool.full : undefined });
				}
			});
			if (running) rows.push({ l: `  ${fg(C.run)}⋯ ${calls.length || thoughts ? "working" : "thinking"}${R}` });
			else if (t.words) rows.push({ l: `  ${fg(C.done)}↳ answered${R}  ${DIM}${t.words} word${t.words === 1 ? "" : "s"}${R}` });
			rows.forEach((r, ri) => {
				const end = ri === rows.length - 1;
				push(` ${col}${end ? "┗━" : "┣━"}${R} ${r.l}`, r.key);
				for (const l of r.detail ?? [])
					for (const w of wrapTextWithAnsi(l, Math.max(4, width - 7))) push(` ${col}${end ? " " : "┃"}${R}   ${DIM}│${R} ${w}`, r.key);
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
