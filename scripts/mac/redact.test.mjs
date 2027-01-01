import { expect, test } from "vitest";
import { gathered, redacted } from "./redact.mjs";

const HOME = "/Users/luca";

test("a log that leaves the computer names nobody and opens nothing", () => {
	const line = redacted(
		[
			"2027-01-02T09:30:00Z ERROR a mail to luca.ferri+1@example.com was not sent:",
			"invite http://localhost:18740/invite/AbCdEf123 code http://localhost:1/x?code=abc",
			"database postgres://postgres:secret@127.0.0.1:1/vera key sk-ant-abcdefgh token Bearer xyz",
			`blob ${"a1".repeat(20)} file ${HOME}/Library/x /Users/sara/y 'Elia' "Catalogo di primavera"`,
			"conversation 0190f3a4-1b2c-7d3e-8f90-123456789abc",
		].join(" "),
		HOME,
	);
	for (const secret of [
		"luca.ferri",
		"AbCdEf123",
		"code=abc",
		"secret",
		"sk-ant",
		"xyz",
		"a1a1a1",
		"/Users/luca",
		"sara",
		"Elia",
		"Catalogo",
	])
		expect(line).not.toContain(secret);
	expect(redacted("Name: MacBook-di-Luca", HOME)).toBe("Name: <name>");
	expect(line).toContain("~/Library/x");
	expect(line).toContain("0190f3a4-1b2c-7d3e-8f90-123456789abc");
	expect(line).toContain("ERROR a mail to <email> was not sent");
});

test("only the lines of Vera's programs are gathered, the last of them", () => {
	const text =
		"2027-01-02T09:00:00Z INFO one\nDammi il conto di Sara Riva\n2027-01-02T09:00:01Z INFO two\nError: three";
	expect(gathered(text, HOME, 2)).toBe(
		"2027-01-02T09:00:01Z INFO two\nError: three\n(1 lines that are not of Vera's programs are left out)",
	);
});
