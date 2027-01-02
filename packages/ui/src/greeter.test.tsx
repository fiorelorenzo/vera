/// <reference types="node" />
/* The pages the server draws have no framework: they carry the pebble as a file, drawn here by the same code as the
   app's, so that the two are one character. `VERA_UPDATE=1` writes the file again. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "@testing-library/react";
import { expect, test } from "vitest";
import { Face } from "./Face";
import { DRAWINGS } from "./faces/drawings";
import { lidMarkup } from "./faces/eyes";

const FILE = join(import.meta.dirname, "../../../crates/server/assets/greeter.svg");

test("the greeter of the server's pages is the pebble of the app", () => {
	const { container } = render(<Face look={{ colour: "yellow", character: "pebble" }} size="hero" />);
	const drawing = container.querySelector("svg > g")?.innerHTML ?? "";
	/* The eyes, and the shut ones that blink over them, are each in a group that the page moves to look around. */
	const lids = lidMarkup(DRAWINGS.pebble, 1, "greeter").replace(/^<g>/, '<g class="look">');
	const made = `<svg class="greeter" viewBox="-4 -4 108 112" aria-hidden="true">${drawing.replace(
		'<g><g class="eye"',
		'<g class="look"><g class="eye"',
	)}<g class="lids">${lids}</g></svg>\n`;
	if (process.env.VERA_UPDATE) writeFileSync(FILE, made);
	expect(made).toContain('class="sclera"');
	expect(made).not.toContain("style=");
	expect(readFileSync(FILE, "utf8")).toBe(made);
});
