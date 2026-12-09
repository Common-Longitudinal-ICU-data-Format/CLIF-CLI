// Self-check: node --experimental-strip-types clif/extension/loop.check.ts
import { fencedCommands, repeatCut, sameCommand } from "./loop.ts";
const eq = (a: unknown, b: unknown, what: string) => {
	if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
};

// Paragraph loop, as seen in a /run: two paragraphs alternating until max tokens. Keep one copy of each.
const head = "The pipeline was executed. No PHI was printed.\n\n";
const loop = "The run file is:\n/project/clif_run/ts/run.log\n\nThe outputs are:\n- data/ directory contents.\n- The run_pipeline.py execution logs.\n  The data/ directory and code/ directory are on-site. No PHI was printed.\n\n";
for (const n of [3, 5, 9]) {
	const s = head + loop.repeat(n);
	eq(s.slice(0, repeatCut(s)).trimEnd(), (head + loop).trimEnd(), `paragraph loop x${n}`);
}
eq(repeatCut(head + loop.repeat(2)), undefined, "two copies are not a loop yet");

// Back-to-back loop with no blank lines, mid-unit (streaming cuts anywhere).
const unit = "The count is 3. I will use that number for the table. ";
const s2 = "Counting rows. " + unit.repeat(4) + "The count";
eq(s2.slice(0, repeatCut(s2, false)), "Counting rows. " + unit, "inline loop");

// Not loops: rules, a table with distinct rows, a normal answer with one repeated sentence.
eq(repeatCut("-".repeat(500)), undefined, "rule");
eq(repeatCut("| a | b |\n|---|---|\n" + Array.from({ length: 50 }, (_, i) => `| row ${i} value | ${i * 7} count |`).join("\n")), undefined, "table");
const ok = "Step 1 ran: environment synced with uv sync.\n\nStep 2 ran: the pipeline finished with exit code 0.\n\nStep 1 ran: environment synced with uv sync.\n\nDone.";
eq(repeatCut(ok), undefined, "one repeat");

// Commands written as text instead of a tool call.
const reply = "1. Sync.\n2. Run.\n\n```bash\n  uv sync\n  uv run python run_pipeline.py\n```\n\n```bash\n  # comment\n$ uv run python code/01_x.py\n```\n\n```\nSuccess: 01_x.py\n```";
eq(fencedCommands(reply), ["uv sync", "uv run python run_pipeline.py", "uv run python code/01_x.py"], "fenced commands");
eq(fencedCommands("```python\nprint(1)\n```"), [], "python block is not a shell command");
eq(sameCommand("uv  run python  run_pipeline.py ", "uv run python run_pipeline.py"), true, "same command");
console.log("ok");
