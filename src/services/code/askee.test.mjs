import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const OWNER = "ada@example.com";
const BO = "bo@example.com";

test("each person's cards ask that person, and publishing they may not do asks the owner and says so", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "code-askee-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const questions = createGateBroker({ dir: () => join(dir, "gates") });
  const service = createCodeService({
    stateDir: dir,
    owner: OWNER,
    installations: [{ id: "lin", delegators: [{ email: OWNER }, { email: BO }] }],
    trackers: new Map([["lin", fakeTracker()]]),
    projects: [{ id: "app", repos: [{ repo: "example/app", branch: "main" }], delivery: { preview: { trigger: "none" }, production: { trigger: "workflow:deploy.yml", mode: "ask" } } }],
    questions,
    strings: chatStrings("en").code,
    notify: () => {},
  });
  const asked = async (identifier, person, runner) => {
    service.board.enqueue({ installation: "lin", project: "app", delivery: identifier, person, card: { id: identifier, identifier, priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
    service.board.report(runner, { person, canRun: true, capacity: 1 });
    const claim = await service.board.assign({ runner, capacity: 1 });
    await service.tools.ask(claim, { question: `About ${identifier}?` });
    const { gates } = await questions.list({});
    return gates.find((gate) => gate.question.includes(`About ${identifier}?`));
  };
  assert.equal((await asked("APP-1", OWNER, "u-ada/laptop")).userId, "u-ada");
  assert.equal((await asked("APP-2", BO, "u-bo/laptop")).userId, "u-bo");

  // Bo's card, at production: Bo may not publish.
  service.store.update((state) => Object.assign(state.cards["lin:APP-2"], { state: "delivering", delivery: { step: "production", repo: "example/app", base: "main", url: "https://github.com/example/app/pull/2", startedAt: 0 } }));
  await service.tick();
  const { gates } = await questions.list({});
  const release = gates.find((gate) => gate.form.about.kind === "release");
  assert.equal(release.userId, "u-ada", "the owner is asked, on their own devices");
  assert.match(release.question, /bo@example\.com delegated this card/);
  assert.equal(release.form.code, true);
});

test("with production automatic, the merge that releases is not asked of who may not publish", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "code-askee-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const questions = createGateBroker({ dir: () => join(dir, "gates") });
  const service = createCodeService({
    stateDir: dir,
    owner: OWNER,
    installations: [{ id: "lin", delegators: [{ email: BO }] }],
    trackers: new Map([["lin", fakeTracker()]]),
    projects: [{ id: "app", repos: [{ repo: "example/app", branch: "main" }], delivery: { merge: "ask", preview: { trigger: "none" }, production: { trigger: "workflow:deploy.yml", mode: "auto" } } }],
    questions,
    userIdOf: (email) => (email === OWNER ? "u-owner" : "u-bo"),
    strings: chatStrings("en").code,
    notify: () => {},
  });
  service.board.enqueue({ installation: "lin", project: "app", delivery: "d", person: BO, card: { id: "c", identifier: "APP-3", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  service.store.update((state) => Object.assign(state.cards["lin:c"], { state: "delivering", delivery: { step: "merge", repo: "example/app", base: "main", url: "https://github.com/example/app/pull/3", startedAt: 0 } }));
  await service.tick();
  const { gates } = await questions.list({});
  assert.equal(gates[0].userId, "u-owner");
  assert.match(gates[0].question, /delegated this card/);
});
