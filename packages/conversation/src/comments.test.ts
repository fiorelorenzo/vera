/* What a comment on a line travels as, and what the checks of a job are. */
import type { Message, Work } from "@vera/client";
import { expect, test } from "vitest";
import { checksOf } from "./checks";
import { type Comment, read, sent, written } from "./comments";

const COMMENTS: Comment[] = [
	{ id: "a1a1", path: "src/a b.ts", line: 9, removed: false, quote: ["> not a quote", ""], text: "Perché?\n\nE qui?" },
	{ id: "b2b2", path: "README.md", line: 3, removed: true, quote: ["# Titolo"], text: "Rimettilo." },
];

test("comments are read back as they were written, and other words are not taken for them", () => {
	expect(read(written(COMMENTS))).toEqual(COMMENTS);
	expect(read("Guarda README.md:3 e dimmi")).toBeUndefined();
	expect(read("12:30 va bene?")).toBeUndefined();
});

test("an answer of the agent is put under its comment", () => {
	const message = {
		id: "m1",
		author: { kind: "person", id: "luca" },
		at: 1,
		text: written(COMMENTS),
		state: { over: "done" },
	} as Message;
	const answer = {
		n: 1,
		at: 2,
		after: "m1",
		did: "step",
		step: "s",
		tool: "answer_comment",
		intent: null,
		input: JSON.stringify({ id: "b2b2", answer: "Rimesso." }),
		more: false,
		result: { ok: true, output: "", more: false },
	} as Work;
	expect(sent([message], [answer]).map((one) => one.answer)).toEqual([undefined, "Rimesso."]);
});

test("a check run before a later change says so", () => {
	const ran = (n: number, tool: string, input: object, ok: boolean) =>
		({
			n,
			at: n,
			after: "m1",
			did: "step",
			step: `s${n}`,
			tool,
			intent: null,
			input: JSON.stringify(input),
			more: false,
			result: { ok, output: "out", more: false },
		}) as Work;
	const checks = checksOf([
		ran(1, "bash", { command: "pnpm test" }, true),
		ran(2, "write", { path: "a.ts", content: "" }, true),
		ran(3, "bash", { command: "cargo clippy" }, false),
		ran(4, "bash", { command: "ls" }, true),
	]);
	expect(checks.map(({ command, ok, stale }) => [command, ok, stale])).toEqual([
		["pnpm test", true, true],
		["cargo clippy", false, false],
	]);
});
