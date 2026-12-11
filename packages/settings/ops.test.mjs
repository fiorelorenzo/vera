import test from "node:test";
import assert from "node:assert/strict";
import { OpsError, applyOps, getAt, keepLayout, pathToString } from "./ops.mjs";

const DOC = `# the top comment
id: demo
features:
  # keep this one
  watch: true
  pages: false
voices:
  - id: chat
    label: Aria # the name
    servers: [a, b]
  - id: other
    label: Other
`;

test("set, unset and append change the value and leave every other comment alone", () => {
  const out = applyOps(DOC, [
    { op: "set", path: ["features", "watch"], value: false },
    { op: "unset", path: ["features", "pages"] },
    { op: "append", path: ["voices"], value: { id: "third", label: "Third" } },
    { op: "set", path: ["voices", 0, "servers"], value: ["a"] },
  ]);
  assert.match(out, /# the top comment/);
  assert.match(out, /# keep this one/);
  assert.match(out, /label: Aria # the name/);
  assert.match(out, /watch: false/);
  assert.doesNotMatch(out, /pages/);
  assert.match(out, /id: third/);
  assert.match(out, /servers:\n\s+- a\n/);
  assert.equal(getAt({ a: [{ b: 1 }] }, ["a", 0, "b"]), 1);
  assert.equal(pathToString(["voices", 0, "avatar", "hue"]), "voices[0].avatar.hue");
});

test("a missing parent is created for a set, never a list element", () => {
  assert.match(applyOps(DOC, [{ op: "set", path: ["brand", "theme", "accent"], value: "#112233" }]), /brand:\n {2}theme:\n {4}accent: "#112233"|accent: "#112233"/);
  assert.throws(() => applyOps(DOC, [{ op: "set", path: ["nothing", 0, "x"], value: 1 }]), OpsError);
});

const bad = (ops, match) => assert.throws(() => applyOps(DOC, ops), (err) => err instanceof OpsError && match.test(err.message));

test("malformed operations are refused with a message that names the operation", () => {
  bad([], /at least one operation/);
  bad([{ op: "delete", path: ["id"] }], /set, unset or append/);
  bad([{ op: "set", path: [], value: 1 }], /1 to 12 keys/);
  bad([{ op: "set", path: ["__proto__", "x"], value: 1 }], /not a usable key/);
  bad([{ op: "set", path: ["constructor"], value: 1 }], /not a usable key/);
  bad([{ op: "set", path: ["id"] }], /needs a value/);
  bad([{ op: "unset", path: ["id"], value: 1 }], /takes no value/);
  bad([{ op: "set", path: ["id"], value: () => 1 }], /JSON/);
  bad([{ op: "set", path: ["id"], value: { __proto__x: 1, constructor: 1 } }], /not a usable key/);
  bad([{ op: "set", path: ["id"], value: "x".repeat(70000) }], /at most/);
  bad([{ op: "set", path: ["voices", 5, "label"], value: "x" }], /no element 5/);
  bad([{ op: "set", path: ["voices", 5], value: "x" }], /use append/);
  bad([{ op: "append", path: ["id"], value: 1 }], /not a list/);
  bad([{ op: "unset", path: ["nothing"] }], /nothing there/);
  bad([{ op: "set", path: ["id", "inside"], value: 1 }], /Expected YAML collection|not something/);
  bad([{ op: "set", path: ["features", 0], value: 1 }], /name, not an index/);
  assert.throws(() => applyOps(DOC, Array.from({ length: 201 }, () => ({ op: "set", path: ["id"], value: "x" }))), /at most 200/);
  assert.throws(() => applyOps("a: [", [{ op: "set", path: ["a"], value: 1 }]), /not valid YAML/);
});

const LAID_OUT = `# the top comment
id: demo
description: "Quoted, with: a colon"
features:
  watch: true
  pages: false
models:
  - { id: a, label: Model A }
  - { id: b, label: 'Model B' }
tags: [ one, two ]
servers:
  - name: first
    url: http://127.0.0.1:1/mcp
    # trailing note of the first

  # about the second, after a blank line, at the item's own indent
  - name: second
    url: http://127.0.0.1:2/mcp
list:
- plain
- layout
`;

test("a change touches its own line only: flow padding, quotes, comments and indents elsewhere come back byte for byte", () => {
  const out = applyOps(LAID_OUT, [{ op: "set", path: ["features", "watch"], value: false }]);
  const before = LAID_OUT.split("\n");
  const after = out.split("\n");
  assert.equal(after.length, before.length);
  const changed = before.flatMap((line, i) => (line === after[i] ? [] : [[line, after[i]]]));
  assert.deepEqual(changed, [["  watch: true", "  watch: false"]]);
});

test("an element appended to a list leaves every line of the file as it was, flow maps beside it included", () => {
  const out = applyOps(LAID_OUT, [{ op: "append", path: ["models"], value: { id: "c", label: "Model C" } }]);
  const was = LAID_OUT.split("\n");
  const now = out.split("\n");
  assert.deepEqual(now.filter((line) => line !== "  - id: c" && line !== "    label: Model C"), was);
});

test("keepLayout gives up on a result that would mean something else, and returns the library's text", () => {
  assert.equal(keepLayout("a: 1\nb: 2\n", "a: 1\nb: 3\n"), "a: 1\nb: 3\n");
  // `x` moved under another parent: the old indent would change the meaning, so the new text stays.
  assert.equal(keepLayout("a:\n  x: 1\nb: 2\n", "a: {}\nb:\n  x: 1\n"), "a: {}\nb:\n  x: 1\n");
});
