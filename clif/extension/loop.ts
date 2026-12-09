// Pure helpers for two MedGemma failure modes (no Pi imports, so loop.check.ts can test them with plain node).

// Where to cut a reply that has started repeating itself, or undefined. Two shapes:
// - a unit of 40-2000 chars repeated 3 times back to back at the end ("The count is 3. I will use that." x N);
// - a paragraph of 40+ chars appearing for the 3rd time ("The run file is …\n\nThe outputs are …" x N).
// Returns the length of text to keep: everything before the first repeat, so one copy stays.
// paragraphs: also run the paragraph check (O(n), so the caller does it only when a line ended).
export function repeatCut(s: string, paragraphs = true): number | undefined {
	const n = s.length;
	for (let p = 40; p <= 2000 && p * 3 <= n; p++) {
		if (s.charCodeAt(n - 1) !== s.charCodeAt(n - 1 - p)) continue;
		const unit = s.slice(n - p);
		if (unit !== s.slice(n - 2 * p, n - p) || unit !== s.slice(n - 3 * p, n - 2 * p)) continue;
		if (new Set(unit).size < 10) continue; // "-----" rules, padding: not a loop
		let i = n - 3 * p;
		while (i > 0 && s[i - 1] === s[i - 1 + p]) i--; // back to where the repetition began
		// Any rotation of the unit repeats too: cut at a line end, else a word end, so the copy kept is whole.
		const nl = s.indexOf("\n", i);
		const ws = s.slice(i, i + p).search(/\s/);
		return (nl >= 0 && nl < i + p ? nl + 1 : ws >= 0 ? i + ws + 1 : i) + p;
	}
	if (!paragraphs) return;
	const seen = new Map<string, { second?: number; count: number }>();
	const re = /[^\n]+(?:\n(?!\s*\n)[^\n]*)*/g; // paragraphs: runs of lines split by blank lines
	for (let m: RegExpExecArray | null; (m = re.exec(s)); ) {
		const key = m[0].replace(/\s+/g, " ").trim();
		if (key.length < 40 || key.startsWith("```")) continue;
		const e = seen.get(key) ?? { count: 0 };
		seen.set(key, e);
		if (++e.count === 2) e.second = m.index;
		if (e.count >= 3) return e.second;
	}
}

// Shell commands the reply shows in ```bash / sh / shell / zsh / console blocks (comments and blanks dropped,
// "$ " prompts stripped). The model sometimes writes these instead of calling the bash tool: then nothing ran.
export function fencedCommands(s: string): string[] {
	const out: string[] = [];
	for (const m of s.matchAll(/```(?:bash|sh|shell|zsh|console)[^\n]*\n([\s\S]*?)```/g))
		for (const line of m[1]!.split("\n")) {
			const cmd = line.trim().replace(/^\$\s+/, "");
			if (cmd && !cmd.startsWith("#")) out.push(cmd);
		}
	return out;
}

export const sameCommand = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
