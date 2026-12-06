// CLIF: the puppy drawn beside the CLIF CLI header; it lives off the agent's activity.
// /pet toggles it; /pet <red|orange|yellow|green|blue|indigo|violet> recolors; /pet feed, /pet pat care for it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const COLORS = {
	red: [229, 56, 59],
	orange: [255, 140, 66],
	yellow: [255, 210, 63],
	green: [61, 220, 132],
	blue: [58, 134, 255],
	indigo: [94, 96, 206],
	violet: [179, 136, 235],
} as const;
export type ColorName = keyof typeof COLORS;
export type Mood = "idle" | "working" | "happy" | "hungry" | "sleep";
export type PetState = { color: ColorName; food: number; joy: number; at: number };

const WHITE = [245, 245, 245]; // constant: medical cross, collar, eye glint
const BRAND = [193, 18, 31]; // CLIF red: frame, laptop
const DIM = [120, 90, 92];
const INK = [15, 8, 9]; // eye, nose
const TONGUE = [255, 120, 140];
const GREY = [90, 80, 82]; // laptop base
const FOOD_DECAY_MS = 20 * 60_000;
const JOY_DECAY_MS = 15 * 60_000;
const SLEEP_AFTER_MS = 3 * 60_000;

const fg = ([r, g, b]: readonly number[]) => `\x1b[38;2;${r};${g};${b}m`;
const bg = ([r, g, b]: readonly number[]) => `\x1b[48;2;${r};${g};${b}m`;

// Pixel art (two pixels per terminal row): a puppy at a laptop with a medical cross.
// b body, l light body, d dark body (ear, legs), w white, k eye/nose, r laptop, g laptop base, t tongue.
const PUP = [
	".......bbbbbb...................",
	".....bbllllbbbb.................",
	"....bblllbbbbbbb................",
	"...dddbbbbbbbbbbb...............",
	"..ddddddbbbbbbbbb...............",
	".dddddddbbbbbkwbbll.............",
	".dddddddbbbbbkkblllll...........",
	".dddddddbbbbbbbbllllkk..........",
	".ddddddbbbbbbbbbllllkk..........",
	"..ddddddbbbbbbbbblll............",
	"..ddddd..bbbbbbbbb..............",
	"...ddd....wbbbbbw...............",
	"....d.....bwbbbwbbbll...........",
	".........bbbwwwlbbblll..........",
	"........bbbbbrrllbb.rrrrrrrrrr..",
	".......bbbbbbrrlllb.rrrrwwrrrr..",
	"......bdbbbbbbllllb.rrrrwwrrrr..",
	".....bbddbbbbblllb..rwwwwwwwwr..",
	".....bbbddbbbbllb...rwwwwwwwwr..",
	"....bbbbbdbbbdllb...rrrrwwrrrr..",
	"....bbbbbbdbbdlbb...rrrrwwrrrr..",
	"....bbbbbbdbbdbbb...rrrrrrrrrr..",
	"....bbbbbllbbllll.gggggggggggggg",
	".....llll.......................",
];
const put = (g: string[], y: number, x: number, c: string) => {
	g[y] = g[y]!.slice(0, x) + c + g[y]!.slice(x + 1);
};
const eyes = (g: string[], top: string, bottom: string) => {
	put(g, 5, 13, top[0]!), put(g, 5, 14, top[1]!), put(g, 6, 13, bottom[0]!), put(g, 6, 14, bottom[1]!);
};

export function pixels(mood: Mood, frame: number): string[] {
	const g = [...PUP];
	if (mood === "sleep") {
		eyes(g, "bb", "kk");
		for (let y = 14; y <= 21; y++) g[y] = g[y]!.slice(0, 20) + g[y]!.slice(20).replace(/[rw]/g, "d"); // screen off
		return g;
	}
	if (mood === "working") {
		if (frame % 2) put(g, 12, 19, "."), put(g, 12, 20, "."), put(g, 14, 19, "l"); // paw taps the laptop
		const scan = 14 + (frame % 8); // scan line sweeps the screen
		g[scan] = g[scan]!.slice(0, 20) + g[scan]!.slice(20, 30).replace(/r/g, "l") + g[scan]!.slice(30);
	}
	if (mood === "happy") eyes(g, "bk", "kb"), put(g, 9, 18, "t"), put(g, 10, 18, "t");
	else if (mood === "hungry") eyes(g, "bb", "kk"), put(g, 9, 18, "t");
	else if (frame % 8 === 0) eyes(g, "bb", "kk"); // blink
	return g;
}

function sprite(mood: Mood, frame: number, body: readonly number[]): string[] {
	const pal: Record<string, readonly number[]> = {
		b: body,
		l: body.map((v) => Math.round(v + (255 - v) * 0.55)),
		d: body.map((v) => Math.round(v * 0.6)),
		w: WHITE,
		k: INK,
		r: BRAND,
		g: GREY,
		t: TONGUE,
	};
	const g = pixels(mood, frame);
	const rows: string[] = [];
	for (let y = 0; y < g.length; y += 2) {
		let line = "";
		for (let x = 0; x < g[y]!.length; x++) {
			const t = g[y]![x]!;
			const b = g[y + 1]![x]!;
			// "." is transparent: the terminal's own background shows through.
			if (t === "." && b === ".") line += "\x1b[49m ";
			else if (t === ".") line += `\x1b[49m${fg(pal[b]!)}▄`;
			else line += `${fg(pal[t]!)}${b === "." ? "\x1b[49m" : bg(pal[b]!)}▀`;
		}
		rows.push(`${line}\x1b[0m`);
	}
	return rows;
}

const SAYS: Record<Mood, string[]> = {
	idle: ["on call", "all vitals ok", "*wags*"],
	working: ["typing...", "reading charts", "checking vitals"],
	happy: ["good boy!", "♥ ♥ ♥"],
	hungry: ["hungry... /pet feed"],
	sleep: ["z z Z", "z Z z"],
};

export type PetView = { dog: string[]; status: string };

export function renderPet(s: PetState, mood: Mood, frame: number): PetView {
	const body = COLORS[s.color];
	const says = SAYS[mood][Math.floor(frame / 6) % SAYS[mood].length]!;
	return { dog: sprite(mood, frame, body), status: `${fg(body)}\x1b[1mCLIF\x1b[22m ${fg(DIM)}${says}\x1b[0m` };
}

// Mini dog for the one-line "Working..." indicator: braille gives 2x4 dots per cell, enough for legs.
const MINI = [
	["........##..", "#......####.", ".#########..", ".#.#..#.#..."],
	["#.......##..", ".......####.", ".#########..", "..#.#..#.#.."],
];
const DOT = [
	[0x01, 0x08],
	[0x02, 0x10],
	[0x04, 0x20],
	[0x40, 0x80],
];

export function miniFrames(color: ColorName): string[] {
	const laptop = `${bg(BRAND)}${fg(WHITE)}\x1b[1m+\x1b[0m`;
	return MINI.map((rows) => {
		let cells = "";
		for (let cx = 0; cx < rows[0]!.length; cx += 2) {
			let bits = 0;
			for (let y = 0; y < 4; y++) for (let dx = 0; dx < 2; dx++) if (rows[y]![cx + dx] === "#") bits |= DOT[y]![dx]!;
			cells += String.fromCharCode(0x2800 + bits);
		}
		return `${fg(COLORS[color])}${cells}\x1b[0m${laptop}`;
	});
}

// Stats decay with wall-clock time, also while pi is closed.
export function decay(s: PetState, now: number): PetState {
	const food = Math.max(0, s.food - Math.floor((now - s.at) / FOOD_DECAY_MS));
	const joy = Math.max(0, s.joy - Math.floor((now - s.at) / JOY_DECAY_MS));
	return food === s.food && joy === s.joy ? s : { ...s, food, joy, at: now };
}

const FILE = join(process.env.CLIF_HOME ?? join(homedir(), ".clif"), "pet.json");

function load(): PetState {
	try {
		const s = JSON.parse(readFileSync(FILE, "utf8")) as PetState;
		if (s.color in COLORS) return decay(s, Date.now());
	} catch {}
	return { color: "red", food: 10, joy: 10, at: Date.now() };
}

function save(s: PetState) {
	if (!existsSync(dirname(FILE))) mkdirSync(dirname(FILE), { recursive: true });
	writeFileSync(FILE, JSON.stringify(s));
}

// The CLIF header (index.ts) draws the dog next to the title; it asks for frames over this event.
export const PET_EVENT = "clif:pet";

export default function pet(pi: ExtensionAPI) {
	let state = load();
	let working = false;
	let happyUntil = 0;
	let lastActive = Date.now();
	let hidden = false;
	let frame = 0;

	const mood = (now: number): Mood =>
		working ? "working"
		: now < happyUntil ? "happy"
		: state.food < 3 ? "hungry"
		: now - lastActive > SLEEP_AFTER_MS ? "sleep"
		: "idle";

	const update = (patch: Partial<PetState>) => {
		state = { ...state, ...patch };
		save(state);
	};

	// Called by the header on each 500 ms tick.
	const render = (): PetView | undefined => {
		frame++;
		const next = decay(state, Date.now());
		if (next !== state) update(next);
		return hidden ? undefined : renderPet(state, mood(Date.now()), frame);
	};
	const mini = (ctx: ExtensionContext) =>
		ctx.hasUI && ctx.ui.setWorkingIndicator(hidden ? undefined : { frames: miniFrames(state.color), intervalMs: 250 });
	pi.events.emit(PET_EVENT, render);
	pi.on("session_start", (_e, ctx) => {
		pi.events.emit(PET_EVENT, render);
		mini(ctx);
	});
	pi.on("agent_start", (_e, ctx) => {
		working = true;
		lastActive = Date.now();
		const says = SAYS.working[Math.floor(Math.random() * SAYS.working.length)]!;
		if (ctx.hasUI) ctx.ui.setWorkingMessage(`CLIF is ${says.replace("...", "")}...`);
	});
	pi.on("agent_end", () => {
		working = false;
		lastActive = Date.now();
		happyUntil = lastActive + 4000;
		update({ joy: Math.min(10, state.joy + 1) });
	});

	const ARGS = [...Object.keys(COLORS), "feed", "pat", "hide", "show"];
	pi.registerCommand("pet", {
		description: "CLIF the stethoscope dog: /pet [color|feed|pat|hide|show]",
		getArgumentCompletions: (prefix) => {
			const items = ARGS.filter((a) => a.startsWith(prefix)).map((a) => ({ value: a, label: a }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			lastActive = Date.now();
			if (arg in COLORS) update({ color: arg as ColorName });
			else if (arg === "feed") update({ food: 10 });
			else if (arg === "pat") update({ joy: Math.min(10, state.joy + 3) });
			else if (arg === "hide" || arg === "show" || arg === "") hidden = arg === "hide" || (arg === "" && !hidden);
			else return ctx.ui.notify(`Try: /pet ${ARGS.join(" | ")}`, "warning");
			if (arg === "feed" || arg === "pat") happyUntil = Date.now() + 4000;
			mini(ctx);
		},
	});
}
