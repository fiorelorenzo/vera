import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { enumMessage, fieldMessage, withoutShadowedIssues } from "./zod-messages.mjs";
import { parseTenantText } from "../tenant/tenant.mjs";

// What a person reads when a tenant file has a field wrong: `path: message`, as the loader shows it.
function problems(schema, value) {
  const result = schema.safeParse(value, { error: fieldMessage });
  assert.equal(result.success, false, `${JSON.stringify(value)} should be refused`);
  return withoutShadowedIssues(result.error.issues).map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`);
}

test("a field left out is Required, and a field of the wrong type says what it was given", () => {
  const schema = z.object({ name: z.string(), port: z.number(), on: z.boolean(), tags: z.array(z.string()), limits: z.object({ rpm: z.number() }) });
  assert.deepEqual(problems(schema, {}), ["name: Required", "port: Required", "on: Required", "tags: Required", "limits: Required"]);
  assert.deepEqual(problems(schema, { name: 5, port: "80", on: null, tags: {}, limits: [] }), [
    "name: Expected string, received number",
    "port: Expected number, received string",
    "on: Expected boolean, received null",
    "tags: Expected array, received object",
    "limits: Expected object, received array",
  ]);
});

test("a number that must be whole is told it was given a float, and a record is an object", () => {
  assert.deepEqual(problems(z.object({ port: z.number().int() }), { port: 80.5 }), ["port: Expected integer, received float"]);
  assert.deepEqual(problems(z.object({ labels: z.record(z.string(), z.string()) }), { labels: "x" }), ["labels: Expected object, received string"]);
});

test("a value outside an enum names what was allowed and what was given", () => {
  const schema = z.object({ mode: z.enum(["ask", "allow"]) });
  assert.deepEqual(problems(schema, { mode: "never" }), ["mode: Invalid enum value. Expected 'ask' | 'allow', received 'never'"]);
  assert.deepEqual(problems(schema, { mode: 3 }), ["mode: Expected 'ask' | 'allow', received number"]);
  assert.deepEqual(problems(schema, {}), ["mode: Required"]);
  assert.equal(enumMessage(["a", "b"], "c"), "Invalid enum value. Expected 'a' | 'b', received 'c'");
});

test("a literal, a key the schema does not know and a union nobody matches", () => {
  assert.deepEqual(problems(z.object({ version: z.literal(2) }), { version: 3 }), ["version: Invalid literal value, expected 2"]);
  assert.deepEqual(problems(z.object({ kind: z.literal("http") }), { kind: "ftp" }), ['kind: Invalid literal value, expected "http"']);
  assert.deepEqual(problems(z.object({ a: z.string() }).strict(), { a: "x", extra: 1, other: 2 }), ["<root>: Unrecognized key(s) in object: 'extra', 'other'"]);
  assert.deepEqual(problems(z.object({ v: z.union([z.string(), z.number()]) }), { v: true }), ["v: Invalid input"]);
});

test("a discriminated union with no arm for the value names the arms", () => {
  const schema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("stdio") }), z.object({ kind: z.literal("http") })]);
  assert.deepEqual(problems(schema, { kind: "ssh" }), ["kind: Invalid discriminator value. Expected 'stdio' | 'http'"]);
});

test("a string that does not have the format, and the limits on length and size", () => {
  assert.deepEqual(problems(z.object({ id: z.string().regex(/^[a-z]+$/) }), { id: "A1" }), ["id: Invalid"]);
  assert.deepEqual(problems(z.object({ mail: z.string().email() }), { mail: "nobody" }), ["mail: Invalid email"]);
  assert.deepEqual(problems(z.object({ s: z.string().min(3) }), { s: "ab" }), ["s: String must contain at least 3 character(s)"]);
  assert.deepEqual(problems(z.object({ s: z.string().max(2) }), { s: "abc" }), ["s: String must contain at most 2 character(s)"]);
  assert.deepEqual(problems(z.object({ l: z.array(z.string()).min(1) }), { l: [] }), ["l: Array must contain at least 1 element(s)"]);
  assert.deepEqual(problems(z.object({ l: z.array(z.string()).max(1) }), { l: ["a", "b"] }), ["l: Array must contain at most 1 element(s)"]);
  assert.deepEqual(problems(z.object({ n: z.number().min(1024) }), { n: 80 }), ["n: Number must be greater than or equal to 1024"]);
  assert.deepEqual(problems(z.object({ n: z.number().max(10) }), { n: 11 }), ["n: Number must be less than or equal to 10"]);
  assert.deepEqual(problems(z.object({ n: z.number().gt(0) }), { n: 0 }), ["n: Number must be greater than 0"]);
  assert.deepEqual(problems(z.object({ n: z.number().lt(5) }), { n: 5 }), ["n: Number must be less than 5"]);
  assert.deepEqual(problems(z.object({ n: z.number().multipleOf(5) }), { n: 7 }), ["n: Number must be a multiple of 5"]);
});

test("a record key that fails is reported at the key, in the words of the key's own check", () => {
  const schema = z.object({ labels: z.record(z.string().regex(/^[a-z]+$/), z.string()) });
  assert.deepEqual(problems(schema, { labels: { Bad1: "x" } }), ["labels.Bad1: Invalid"]);
});

test("a message the schema wrote itself is kept, and a check with none falls back to zod's own", () => {
  assert.deepEqual(problems(z.object({ s: z.string().min(3, "too short") }), { s: "ab" }), ["s: too short"]);
  assert.deepEqual(problems(z.object({ s: z.string().refine((v) => v === "ok", "must be ok") }), { s: "no" }), ["s: must be ok"]);
  assert.equal(fieldMessage({ code: "custom", input: "x" }), undefined);
});

test("a value of the wrong type is reported as that and not also as too short", () => {
  assert.deepEqual(problems(z.object({ s: z.string().min(3) }), { s: ["a", "b"] }), ["s: Expected string, received array"]);
  const raw = z.object({ s: z.string().min(3) }).safeParse({ s: ["a", "b"] }, { error: fieldMessage }).error.issues;
  assert.ok(raw.length > 1, "zod 4 reports the length check as well, which withoutShadowedIssues drops");
});

test("the loader shows the same words in front of the file and the field", () => {
  assert.throws(
    () => parseTenantText("id: 5\nmodels: []\nbogus: 1\n", "acme/tenant.yaml"),
    (error) => {
      const lines = error.message.split("\n");
      assert.ok(lines.includes("tenant.yaml: acme/tenant.yaml id: Expected string, received number"));
      assert.ok(lines.includes("tenant.yaml: acme/tenant.yaml persona: Required"));
      assert.ok(lines.includes("tenant.yaml: acme/tenant.yaml <root>: Unrecognized key(s) in object: 'bogus'"));
      assert.ok(error.issues.every((issue) => Array.isArray(issue.path) && typeof issue.message === "string"));
      return true;
    },
  );
});
