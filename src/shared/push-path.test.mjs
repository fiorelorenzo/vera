import { test } from "node:test";
import assert from "node:assert/strict";
import { appPath, isAppPath } from "./push-path.mjs";

test("a path of this app is accepted", () => {
  for (const ok of ["/", "/c/new", "/c/abc?task=LOR-1", "/artifacts/a-b", "/c/new?browser=personal&ask=gate-1"]) assert.equal(isAppPath(ok), true, ok);
});

test("anything that leaves this origin or carries a control character is refused", () => {
  for (const bad of ["https://evil.example/", "//evil.example", "/\\evil.example", "http://127.0.0.1:6190/d/x/y", "c/new", "", "/a b", "/a\nb", "javascript:alert(1)", null, undefined, 7, `/${"a".repeat(600)}`]) {
    assert.equal(isAppPath(bad), false, String(bad));
  }
});

test("deep links are built in the shape the panels read", () => {
  assert.equal(appPath({ conversationId: "c1", task: "LOR-5" }), "/c/c1?task=LOR-5");
  assert.equal(appPath({ task: "LOR-5" }), "/c/new?task=LOR-5");
  assert.equal(appPath({ browser: "personal" }), "/c/new?browser=personal");
  assert.equal(appPath({ browser: "personal", control: true }), "/c/new?browser=personal&control=1");
  assert.equal(appPath({ browser: "personal", ask: "gate-1" }), "/c/new?browser=personal&ask=gate-1");
  assert.equal(appPath({ ask: "gate-1" }), "/c/new?ask=gate-1");
});

test("a value that is not a plain id cannot be smuggled into the path", () => {
  assert.throws(() => appPath({ browser: "a&b=c" }));
  assert.throws(() => appPath({ conversationId: "../x" }));
  assert.throws(() => appPath({ ask: "https://evil.example" }));
});
