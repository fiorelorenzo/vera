// LOR-1154: when the person hands a browser back, the conversation the handoff belongs to answers by itself. The poller asks
// the head to resume it with the browser's mount and the name the panel shows; the head decides whether a take-control from
// the panel resumes (the conversation's latest turn used that mount).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "handoff-resume-"));
process.env.HOME = home;
const { resumeAfterHandoff } = await import("./handoff.mjs");
test.after(() => rmSync(home, { recursive: true, force: true }));

const tenant = {
  locale: { default: "it" },
  servers: [
    { name: "browser", title: { it: "Chrome personale", en: "Personal Chrome" }, transport: { kind: "stdio", args: ["--browserUrl", "http://127.0.0.1:9222"] } },
  ],
};
const listed = { enabled: true, profiles: [{ name: "personal", cdpUrl: "http://127.0.0.1:9222" }, { name: "scratch", cdpUrl: "http://127.0.0.1:9299" }] };

function harness(answer = { ok: true, result: { resumed: true } }) {
  const calls = [];
  return {
    calls,
    deps: { getTenant: () => tenant, listProfiles: async () => listed, resume: async (args) => (calls.push(args), answer) },
  };
}

test("a handoff the assistant asked for resumes its conversation, naming the browser as the panel does", async () => {
  const { calls, deps } = harness();
  const resumed = await resumeAfterHandoff({ id: "h1", profile: "personal", requestedBy: "assistant", conversationId: "c1", userId: "u1", answer: "Ho finito" }, deps);
  assert.equal(resumed, true);
  assert.deepEqual(calls, [{ conversationId: "c1", userId: "u1", handoffId: "h1", requestedBy: "assistant", profile: "personal", mount: "browser", label: "Personale", answer: "Ho finito", fallback: null }]);
});

test("a take-control from the panel is sent with its mount, and the head's refusal is no resume", async () => {
  const { calls, deps } = harness({ ok: true, result: { resumed: false, reason: "the latest turn did not use this browser" } });
  const resumed = await resumeAfterHandoff({ id: "h2", profile: "personal", requestedBy: "person", conversationId: "c1", userId: "u1" }, deps);
  assert.equal(resumed, false);
  assert.equal(calls[0].mount, "browser");
  assert.equal(calls[0].requestedBy, "person");
});

test("nothing is asked for a worker's handoff, a handoff with no conversation, or a take-control of a browser no mount reaches", async () => {
  const { calls, deps } = harness();
  assert.equal(await resumeAfterHandoff({ id: "h3", profile: "personal", requestedBy: "worker:run-1", conversationId: "c1" }, deps), false);
  assert.equal(await resumeAfterHandoff({ id: "h4", profile: "personal", requestedBy: "assistant", conversationId: null }, deps), false);
  assert.equal(await resumeAfterHandoff({ id: "h5", profile: "scratch", requestedBy: "person", conversationId: "c1" }, deps), false);
  assert.deepEqual(calls, []);
});

test("a head that cannot be reached is no resume, so the poller falls back to the line", async () => {
  const { deps } = harness({ ok: false, error: "the head refused the resume (500)" });
  assert.equal(await resumeAfterHandoff({ id: "h6", profile: "personal", requestedBy: "assistant", conversationId: "c1" }, deps), false);
});
