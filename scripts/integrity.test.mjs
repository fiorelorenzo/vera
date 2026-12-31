// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checked } from "./integrity.mjs";

const bytes = Buffer.from("the native part of omp");
const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

describe("a downloaded package", () => {
	it("is taken only when it is the one the registry describes", () => {
		expect(checked(bytes, integrity)).toBe(bytes);
		expect(() => checked(Buffer.from("something else"), integrity)).toThrow("integrity");
		expect(() => checked(bytes, undefined)).toThrow("integrity");
	});
});
