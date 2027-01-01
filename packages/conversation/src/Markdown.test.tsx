import { expect, test } from "vitest";
import { read } from "./Markdown";

/** The least a bound has to let through: what people and agents really write. */
test("a long report, a long table and a long file of code are drawn whole", () => {
	const section = (n: number) =>
		`## Stanza ${n}\n\nLa **parete nord** va rifatta, vedi [la scheda](https://example.com/scheda/${n}) e le note di _Sara Riva_.\n\n- misure prese\n- foto caricate\n- [ ] preventivo da firmare\n\n1. demolire\n2. \`intonacare\`\n\n`;
	let report = "";
	for (let n = 0; report.length < 20_000; n++) report += section(n);
	const table = `| Voce | Quantità | Prezzo | Totale | Nota |\n|---|---:|---:|---:|---|\n${"| Cataloghi | 500 | 1,20 | 600 | **da** [confermare](https://example.com) |\n".repeat(500)}`;
	const code = `\`\`\`ts\n${"const a_b = [c * d, e_f![0] <g>]; // ~ `h`\n".repeat(2000)}\`\`\``;
	for (const text of [report, table, code]) expect(read(text)).toBeDefined();
	expect(read(report)?.filter((token) => token.type === "heading").length).toBeGreaterThan(50);
});

test("long signed links do not make a message too much", () => {
	const signed = (n: number) => `https://files.example.com/preventivo-${n}.pdf?signature=${"Ab3".repeat(500)}`;
	const text = Array.from({ length: 8 }, (_, n) => `- il [preventivo](${signed(n)}) oppure ${signed(n)}`).join("\n");
	expect(read(text)).toBeDefined();
});

/** A generator that gives the same messages at every run. */
function random(seed: number) {
	let state = seed;
	return (below: number) => {
		state = (state * 48_271) % 2_147_483_647;
		return state % below;
	};
}

const PIECES = [
	" ",
	"\u00a0",
	"\t",
	"|",
	"-",
	":",
	"*",
	"**",
	"_",
	"~",
	"`",
	"```",
	"~~~",
	"[",
	"]",
	"(",
	")",
	"<",
	">",
	"!",
	"#",
	"\\",
	"&",
	"1. ",
	"- ",
	"> ",
	"a",
	"parola ",
	"www.example.com ",
	"https://example.com/",
	"a@example.com ",
	"=",
	"+",
];

/** Lines made of a few pieces repeated many times, which is how a reader that backtracks or pairs up is broken. */
function hostile(next: (below: number) => number): string {
	const lines: string[] = [];
	// Most messages are short: a few are as long as a message can be drawn.
	const budget = next(100) === 0 ? 99_000 : next(10) === 0 ? 20_000 : 2000;
	let size = 0;
	while (size < budget) {
		let line = "";
		const parts = 1 + next(4);
		for (let part = 0; part < parts; part++) {
			const piece = `${PIECES[next(PIECES.length)]}${next(3) === 0 ? PIECES[next(PIECES.length)] : ""}`;
			line += piece.repeat(1 + next(next(8) === 0 ? Math.ceil(budget / piece.length) : 12));
		}
		line = line.slice(0, budget - size);
		// The same line many times is a table, a list or a quote that goes on.
		const times = next(6) === 0 ? 1 + next(Math.ceil((budget - size) / (line.length + 1))) : 1;
		for (let i = 0; i < times && size < budget; i++) {
			lines.push(line);
			size += line.length + 1;
		}
		if (next(8) === 0) lines.push("");
	}
	return lines.join("\n");
}

const wide = `${"|a".repeat(2000)}|\n${"|-".repeat(2000)}|\n`;
const NAMED: Record<string, string> = {
	spaces: `${" ".repeat(99_000)}x`,
	"spaces in a sentence": `a${" ".repeat(50_000)}b`,
	"a fence that is not one": `\`\`\`a\`\n\n${wide}${"|x|\n".repeat(4000)}`,
	"a line of a no-break space in a table": `${wide}${"|x|\n".repeat(10)}\u00a0\n${"|x|\n".repeat(4000)}`,
	"a fence closed only in appearance": `\`\`\`\n\`\`\` x\n\`\`\`\n${wide}${"|x|\n".repeat(4000)}`,
	"emphasis after a fence that is not one": `\`\`\`a\`\n\n${"**a* ".repeat(13_000)}`,
	"lists in a line": `${"- ".repeat(600)}x`,
	quotes: `${"> ".repeat(20_000)}x`,
};

/** The longest one message may hold the screen. A second try forgives a pause that is not the message's. */
const MOST_MS = 500;
function time(text: string): number {
	const once = () => {
		const began = performance.now();
		read(text);
		return performance.now() - began;
	};
	const first = once();
	return first < MOST_MS ? first : Math.min(first, once());
}

test("no message holds the screen, however it is made", () => {
	// Compiled before anything is timed.
	for (let seed = 1; seed <= 50; seed++) read(hostile(random(seed)));
	const slow: string[] = [];
	for (const [name, text] of Object.entries(NAMED)) {
		const ms = time(text);
		if (ms >= MOST_MS) slow.push(`${name}: ${Math.round(ms)} ms`);
	}
	for (let seed = 100; seed < 3100 && slow.length < 5; seed++) {
		const ms = time(hostile(random(seed)));
		if (ms >= MOST_MS) slow.push(`seed ${seed}: ${Math.round(ms)} ms`);
	}
	expect(slow).toEqual([]);
}, 300_000);
