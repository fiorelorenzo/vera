// @vitest-environment node
import { describe, expect, it } from "vitest";
import { notices } from "./notices.mjs";

const one = (name, license, texts = [], by = "") => ({ name, license, texts, by });
const APACHE = "Apache License\n   Version 2.0, January 2004";

describe("the third-party notices", () => {
	it("say each text once, with all that carry it", () => {
		const said = notices([one("b 1", "MIT", ["the text"]), one("a 1", "MIT", ["the text"])]);
		expect(said).toBe("a 1 (MIT)\nb 1 (MIT)\n\nthe text");
	});

	it("give a package that ships no text the one of its licence", () => {
		const said = notices([one("a 1", "Apache-2.0", [APACHE]), one("b 1", "MIT OR Apache-2.0")]);
		expect(said).toBe(`a 1 (Apache-2.0)\nb 1 (MIT OR Apache-2.0)\n\n${APACHE}`);
		expect(notices([one("c 1", "MIT", [], "Ada")])).toContain("Copyright (c) Ada\n\nMIT License");
	});

	it("are not written while a text that is owed cannot be given", () => {
		expect(() => notices([one("d 1", "SomethingElse")])).toThrow("d 1 (SomethingElse)");
	});
});
