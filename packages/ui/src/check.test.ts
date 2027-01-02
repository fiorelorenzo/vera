// @vitest-environment node
/// <reference types="node" />
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { check, faults } from "../check.ts";

const tokens = new Set(["--ink", "--space-2"]);

test("a colour, a size or a duration written by a component is found, with its line", () => {
	const css =
		".a {\n\tcolor: #fff;\n\tpadding: var(--space-2) 4px;\n\tbackground: white;\n\ttransition: left 0.2s;\n}\n";
	expect(faults("packages/ui/src/A.module.css", css, tokens)).toEqual([
		"packages/ui/src/A.module.css:2 a colour of its own",
		"packages/ui/src/A.module.css:3 a size of its own",
		"packages/ui/src/A.module.css:4 a colour of its own",
		"packages/ui/src/A.module.css:5 a size of its own",
	]);
	expect(faults("packages/ui/src/A.tsx", '<svg width="20" fill="#14171A" />', tokens)).toHaveLength(3);
	expect(faults("apps/app/src/A.tsx", "<p style={{ padding: 4 }} />", tokens)).toHaveLength(1);
});

test("tokens, shares of the room and breakpoints are not faults", () => {
	const css = `/* 4px */
@media (max-width: 47.5rem) {
	.a:hover {
		color: var(--ink);
		width: min(100%, calc(100dvh - var(--space-2)));
		margin: 0;
	}
}`;
	expect(faults("packages/ui/src/A.module.css", css, tokens)).toEqual([]);
});

test("a token that does not exist is found", () => {
	expect(faults("packages/ui/src/A.module.css", ".a { color: var(--inc); }", tokens)).toEqual([
		"packages/ui/src/A.module.css:1 no token is called --inc",
	]);
});

test("listening for an animation's event, which the app would never hear, is found", () => {
	const page = '<main onAnimationEnd={done} />\nnode.addEventListener("animationiteration", turn);';
	expect(faults("apps/app/src/A.tsx", page, tokens)).toEqual([
		"apps/app/src/A.tsx:1 an animation's event",
		"apps/app/src/A.tsx:2 an animation's event",
	]);
});

test("a text written outside words is found in the product", () => {
	const page = '<input aria-label="Cerca" placeholder={say.search} />';
	expect(faults("packages/ui/src/A.tsx", page, tokens)).toEqual(["packages/ui/src/A.tsx:1 a text outside words"]);
});

test("what only looks like a comment does not hide the code after it", () => {
	const page = '<input accept="image/*" />\n<p style={{ color: "#fff" }} />\n/* a real comment: #fff */';
	expect(faults("packages/ui/src/A.tsx", page, tokens)).toEqual(["packages/ui/src/A.tsx:2 a colour of its own"]);
});

test("sizes and colours that are written another way are found too", () => {
	for (const style of ["{ minHeight: 40 }", "{ maxWidth: 300 }", "{ lineHeight: 2 }", "{ width: share, marginTop: 4 }"])
		expect(faults("packages/ui/src/A.tsx", `<p style={${style}} />`, tokens), style).toHaveLength(1);
	expect(faults("packages/ui/src/A.tsx", '<p style={{ color: "white" }} />', tokens)).toHaveLength(1);
	for (const value of ["color(display-p3 1 0 0)", "navy", "rebeccapurple", "50svh", "10lvh"])
		expect(faults("packages/ui/src/A.module.css", `.a { x: ${value}; }`, tokens), value).toHaveLength(1);
	expect(faults("packages/ui/src/A.tsx", '<p style={{ opacity: 0.5, zIndex: 2, width: "50%" }} />', tokens)).toEqual(
		[],
	);
});

test("a text in a list of choices is found, and one in words is not", () => {
	const page = 'const items = [{ id: "a", label: "Allega", detail: \'Un file\' }];';
	expect(faults("packages/ui/src/A.tsx", page, tokens)).toHaveLength(2);
	const catalogue =
		'const all = words({\n\ten: { x: plural({ one: "a", other: "b" }), label: "Attach" },\n\tit: { label: "Allega" },\n});';
	expect(faults("packages/ui/src/A.tsx", catalogue, tokens)).toEqual([]);
});

test("a link to a part of a page is not a colour", () => {
	expect(faults("packages/ui/src/A.tsx", '<a href="#add">{say.add}</a>', tokens)).toEqual([]);
});

test("a movement without end is a wait, and only the one drawing of it may have one", () => {
	const css = ".a { animation: turn var(--wait-beat) linear infinite; }";
	expect(faults("apps/app/src/A.module.css", css, new Set(["--wait-beat"]))).toEqual([
		"apps/app/src/A.module.css:1 a wait of its own",
	]);
	expect(faults("packages/ui/src/Waiting.module.css", css, new Set(["--wait-beat"]))).toEqual([]);
});

test("the interface as it is has no fault", () => {
	expect(check(fileURLToPath(new URL("../../..", import.meta.url)))).toEqual([]);
});
