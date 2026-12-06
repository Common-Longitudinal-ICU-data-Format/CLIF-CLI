// Self-check: node --experimental-strip-types clif/extension/pet.check.ts
import { COLORS, decay, miniFrames, type Mood, renderPet } from "./pet.ts";
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
for (const color of Object.keys(COLORS) as (keyof typeof COLORS)[])
	for (const mood of ["idle", "working", "happy", "hungry", "sleep"] as Mood[])
		for (let f = 0; f < 12; f++) {
			const { dog, status } = renderPet({ color, food: 7, joy: 3, at: 0 }, mood, f);
			if (dog.length !== 12) throw new Error(`${mood}: ${dog.length} rows`);
			for (const l of dog) if (strip(l).length !== 32) throw new Error(`${color}/${mood}/${f}: width ${strip(l).length}`);
			if (!strip(status).startsWith("CLIF ") || strip(status).includes("food")) throw new Error(status);
		}
const d = decay({ color: "red", food: 10, joy: 10, at: 0 }, 60 * 60_000);
if (d.food !== 7 || d.joy !== 6) throw new Error(JSON.stringify(d));
console.log("ok");
for (const f of miniFrames("red")) if (strip(f).length !== 7) throw new Error(`mini width ${strip(f).length}`);
