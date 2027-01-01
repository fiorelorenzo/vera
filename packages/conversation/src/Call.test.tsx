/* A call shown by its parts leaves nothing of it out: every name and every value of any input is on the screen, also
   twice the same name, long numbers and characters that hide. */
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { Call } from "./Call";
import { parts, patch, visible } from "./parts";

afterEach(cleanup);

const random = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const shown = (input: string, helpers = false) => {
	const view = render(<Call input={input} helpers={helpers} />);
	const text = view.container.textContent ?? "";
	cleanup();
	return text;
};

test("every name and every value of any input is shown", () => {
	for (let seed = 1; seed <= 300; seed++) {
		const chance = random(seed);
		const wanted: string[] = [];
		let next = 0;
		const text = () => {
			const one = `v${next++}${["", " two words", "\nsecond line", "\u202eback", "\u0007"][Math.floor(chance() * 5)]}`;
			wanted.push(visible(one));
			return JSON.stringify(one);
		};
		const value = (depth: number): string => {
			const kind = Math.floor(chance() * (depth > 2 ? 2 : 4));
			if (kind === 0) return text();
			if (kind === 1) {
				const number = `9007199254740993${next++}`;
				wanted.push(number);
				return number;
			}
			const size = Math.floor(chance() * 3);
			if (kind === 2) return `[${Array.from({ length: size }, () => value(depth + 1)).join(",")}]`;
			return object(depth + 1);
		};
		const object = (depth: number): string =>
			`{${Array.from({ length: 1 + Math.floor(chance() * 3) }, () => {
				// The same name twice now and then.
				const field = chance() < 0.3 ? "same" : `f${next++}`;
				wanted.push(field);
				return `${JSON.stringify(field)}:${value(depth)}`;
			}).join(",")}}`;
		const input = object(0);
		for (const helpers of [false, true]) {
			const on = shown(input, helpers);
			for (const one of wanted) expect(on, `seed ${seed}: ${input}`).toContain(one);
			expect(on).not.toContain("\u202e");
		}
	}
});

test("an edit shows the file, what goes and what comes, and every line of it", () => {
	const edit =
		"@@:open a.js\n@@:find\nuno();\n  due();\n@@:rep\ntre();\n@@:after\nquattro();\n@@:open b.js\n@@:newer x\ny\n";
	const on = shown(JSON.stringify({ input: edit, i: "Fixing" }));
	for (const one of ["a.js", "b.js", "uno();", "  due();", "tre();", "quattro();", "@@:newer x", "y", "Fixing"])
		expect(on).toContain(one);
	expect(on).toContain("Goes");
	expect(patch("no patch")).toBeUndefined();
});

test("a text that is not a whole call is shown as it is", () => {
	for (const cut of ['{"command":"rm', "[1,", '{"a" 1}', '{"a":1} x', '"\\q"']) expect(parts(cut)).toBeUndefined();
	expect(shown('{"command":"rm')).toContain('"command": "rm');
});

test("a call that starts helpers says each in a sentence and still shows every value, as it was written", () => {
	for (let seed = 1; seed <= 300; seed++) {
		const chance = random(seed);
		const wanted: string[] = [];
		let next = 0;
		const text = () => {
			const one = `README${next++}${["", " Due Parole", "\nSeconda riga", "\u202eback"][Math.floor(chance() * 4)]}`;
			wanted.push(visible(one));
			return JSON.stringify(one);
		};
		const field = (name: string, often: number) => (chance() < often ? [`"${name}":${text()}`] : []);
		const task = () =>
			`{${[
				...field("name", 0.7),
				...field("task", 1),
				...field("agent", 0.5),
				...field("solutionSpace", 0.5),
				// The same names twice now and then.
				...field("name", 0.2),
				...field("task", 0.2),
				...field("extra", 0.4),
			].join(",")}}`;
		const tasks = () => `"tasks":[${Array.from({ length: 1 + Math.floor(chance() * 3) }, task).join(",")}]`;
		const input = `{${[...field("context", 0.7), tasks(), ...(chance() < 0.2 ? [tasks()] : []), ...field("extra", 0.4)].join(",")}}`;
		const on = shown(input, true);
		for (const one of wanted) expect(on, `seed ${seed}: ${input}`).toContain(one);
	}
});
