// @vitest-environment node
/// <reference types="node" />
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const css = readFileSync(fileURLToPath(new URL("./tokens.css", import.meta.url)), "utf8");
const block = (selector: string) => {
	const from = css.indexOf(`\n${selector} {`);
	const body = css.slice(from, css.indexOf("\n}", from));
	return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*#([0-9a-f]+);/g)].map((found) => [found[1], found[2]]));
};
const light = block(":root");
const themes = { light, dark: { ...light, ...block(':root[data-theme="dark"]') } };
/** How strong the mark of a wait is drawn when its dots rest. */
const waitRest = Number(/--wait-rest: ([\d.]+);/.exec(css)?.[1]);
/** How much of the colour of the agent is in the ring around a field, as the tokens mix it. */
const ringShare = Number(/--ring: color-mix\(in srgb, var\(--agent\) (\d+)%/.exec(css)?.[1]) / 100;

type Rgb = [number, number, number];
const AGENTS = ["yellow", "blue", "coral", "green", "pink", "cyan", "sand", "olive"].map((name) => `--agent-${name}`);

/** The relative luminance of WCAG 2. */
const luminance = (colour: Rgb) => {
	const [r, g, b] = colour.map((part) => {
		const value = part / 255;
		return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	}) as Rgb;
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: Rgb, b: Rgb) => {
	const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
	return (high + 0.05) / (low + 0.05);
};
/** `top` seen through at `share` over `under`. */
const over = (top: Rgb, under: Rgb, share: number) =>
	top.map((part, i) => part * share + (under[i] as number) * (1 - share)) as Rgb;

describe.each(Object.entries(themes))("in the %s theme", (_, theme: Record<string, string>) => {
	const parts = (name: string) => {
		const hex = theme[name];
		if (!hex) throw new Error(`no colour ${name}`);
		const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
		return [0, 2, 4, 6].map((at) => Number.parseInt(full.slice(at, at + 2), 16));
	};
	const colour = (name: string) => parts(name).slice(0, 3) as Rgb;

	// Every colour a text is written in, on every ground it is written on.
	const pairs: [string, string][] = [
		...["--ink", "--muted", "--danger", "--good", "--warning"].flatMap((text) =>
			["--ground", "--surface", "--surface-2"].map((ground): [string, string] => [text, ground]),
		),
		// A count in a tab, the letter of a person.
		["--ink", "--surface-3"],
		// A button that is pressed, the bar of no connection, a count that went wrong.
		["--surface", "--ink"],
		["--surface", "--danger"],
		// The mode of a conversation where nothing is asked.
		["--surface", "--yolo"],
		// A message of the person, the main button, a chosen card, the mark of an agent.
		...AGENTS.map((agent): [string, string] => ["--on-colour", agent]),
		["--on-colour", "--agent-stopped"],
	];
	test.each(pairs)("%s on %s reads at 4.5 to 1", (text, ground) => {
		expect(ratio(colour(text), colour(ground))).toBeGreaterThanOrEqual(4.5);
	});

	test.each([...AGENTS, "--ink"])("a held button in %s still reads once it is full", (agent) => {
		const full = over(colour("--hold-fill"), colour(agent), (parts("--hold-fill")[3] as number) / 255);
		const text = agent === "--ink" ? "--surface" : "--on-colour";
		expect(ratio(colour(text), full)).toBeGreaterThanOrEqual(4.5);
	});

	// The mark takes the colour of the words it is beside: a line, a notice, a button of an agent, the bar.
	const marks: [string, string][] = [
		...["--ink", "--muted", "--warning"].flatMap((text) =>
			["--ground", "--surface", "--surface-2", "--surface-3"].map((ground): [string, string] => [text, ground]),
		),
		["--surface", "--ink"],
		...AGENTS.map((agent): [string, string] => ["--on-colour", agent]),
	];
	test.each(marks)("the mark of a wait in %s is seen at rest on %s", (mark, ground) => {
		expect(ratio(over(colour(mark), colour(ground), waitRest), colour(ground))).toBeGreaterThanOrEqual(3);
	});

	test.each(AGENTS)("the ring of a field in %s is seen on the ground and on a surface", (agent) => {
		const ring = over(colour(agent), colour("--ink"), ringShare);
		for (const ground of ["--ground", "--surface", "--surface-2"])
			expect(ratio(ring, colour(ground))).toBeGreaterThanOrEqual(3);
	});
});

// Safari 16.0, 16.1 and older WebKitGTK drop a whole declaration they cannot read, and a field would have no ring.
test("a token never needs color-mix without a plain one before it", () => {
	let outside = css;
	for (let from = outside.indexOf("@supports"); from >= 0; from = outside.indexOf("@supports"))
		outside = outside.slice(0, from) + outside.slice(outside.indexOf("\n}", from) + 2);
	expect(outside).not.toContain("color-mix(");
	expect(outside).toMatch(/\[data-colour\] \{[^}]*--ring: var\(--ink\)/);
});
