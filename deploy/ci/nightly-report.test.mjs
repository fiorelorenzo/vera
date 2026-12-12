import assert from "node:assert/strict";
import test from "node:test";
import { chronic, collectJest, collectPlaywright, renderIssue } from "./nightly-report.mjs";

const spec = (file, title, status) => ({ file, title, tests: [{ status }] });

test("a Playwright report gives failed and retried tests with their describe titles", () => {
  const report = {
    suites: [
      {
        title: "chat.spec.ts",
        file: "chat.spec.ts",
        specs: [spec("chat.spec.ts", "root test", "expected")],
        suites: [
          { title: "core chat loop", file: "chat.spec.ts", specs: [spec("chat.spec.ts", "streams", "flaky"), spec("chat.spec.ts", "reloads", "unexpected")] },
        ],
      },
    ],
  };
  assert.deepEqual(collectPlaywright(report), {
    failed: ["chat.spec.ts › core chat loop › reloads"],
    retried: ["chat.spec.ts › core chat loop › streams"],
  });
});

test("a jest report names failed cases and a suite that did not run", () => {
  const report = {
    testResults: [
      { name: "/w/apps/librechat/api/a.spec.js", status: "failed", assertionResults: [{ status: "passed", fullName: "ok" }, { status: "failed", fullName: "A does b" }] },
      { name: "/w/apps/librechat/api/b.spec.js", status: "failed", assertionResults: [] },
      { name: "/w/apps/librechat/api/c.spec.js", status: "passed", assertionResults: [] },
    ],
  };
  assert.deepEqual(collectJest(report, "/w/").failed, ["apps/librechat/api/a.spec.js › A does b", "apps/librechat/api/b.spec.js › suite failed to run"]);
});

test("a retried pass fails the night on the third night of the window, not before", () => {
  const history = [["t"], [], ["t"], ["other"]];
  assert.deepEqual(chronic(["t"], history), [{ name: "t", nights: 3 }]);
  assert.deepEqual(chronic(["t"], [["t"], []]), []);
  // The window is fourteen nights, tonight included: the thirteenth earlier night counts, the fourteenth does not.
  const old = Array.from({ length: 13 }, (_, i) => (i === 11 || i === 12 ? ["t"] : []));
  assert.equal(chronic(["t"], old).length, 1);
  assert.equal(chronic(["t"], [...old, ["t"]]).length, 1);
  assert.equal(chronic(["t"], [...old.slice(0, 11), [], [], ["t"]]).length, 0);
});

test("a green night renders no issue, a red one names the test and the lane", () => {
  const green = { date: "2026-12-12", runUrl: "u", lanes: { e2e: "success", install: "skipped" }, failed: [], chronicTests: [] };
  assert.equal(renderIssue(green), null);
  const red = renderIssue({ ...green, lanes: { e2e: "failure", install: "skipped" }, failed: ["chat.spec.ts › streams"] });
  assert.match(red.title, /1 test failing/);
  assert.match(red.body, /chat\.spec\.ts › streams/);
  assert.match(red.body, /`e2e`: failure/);
  assert.doesNotMatch(red.body, /install/);
});
