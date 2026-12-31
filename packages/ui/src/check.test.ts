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

test("a text written outside words is found in the product", () => {
	const page = '<input aria-label="Cerca" placeholder={say.search} />';
	expect(faults("packages/ui/src/A.tsx", page, tokens)).toEqual(["packages/ui/src/A.tsx:1 a text outside words"]);
});

test("the interface as it is has no fault", () => {
	expect(check(fileURLToPath(new URL("../../..", import.meta.url)))).toEqual([]);
});
