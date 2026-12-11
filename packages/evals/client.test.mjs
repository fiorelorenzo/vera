// sendMessage() posts one turn and surfaces any non-started answer as an error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendMessage } from "./client.mjs";

function withCreds(fn) {
  const dir = mkdtempSync(join(tmpdir(), "evals-client-"));
  const credsPath = join(dir, "first-login");
  writeFileSync(credsPath, "email: a@b.test\npass: secret\n");
  const original = process.env.LIBRECHAT_CREDS;
  process.env.LIBRECHAT_CREDS = credsPath;
  try {
    return fn();
  } finally {
    if (original === undefined) delete process.env.LIBRECHAT_CREDS;
    else process.env.LIBRECHAT_CREDS = original;
    rmSync(dir, { recursive: true, force: true });
  }
}

const loginResponse = () => ({ ok: true, json: async () => ({ token: "t" }) });
const startedResponse = (conversationId = "c1") => ({
  ok: true,
  json: async () => ({ streamId: "s1", conversationId, status: "started" }),
});
const badRequestResponse = () => ({ ok: false, status: 400, json: async () => ({ type: "invalid_request" }) });

function fakeFetchSequence(responses) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    if (url.includes("/api/auth/login")) return loginResponse();
    return responses.shift();
  };
  return { fetchFn, calls };
}

test("sendMessage: a refused send throws once and is never retried", async () => {
  await withCreds(async () => {
    const { fetchFn, calls } = fakeFetchSequence([badRequestResponse(), startedResponse()]);
    await assert.rejects(
      sendMessage({ agentId: "a1", text: "hi", fetchFn }),
      /sendMessage failed: 400/,
    );
    assert.equal(calls.filter((c) => c.url.includes("/api/agents/chat/agents")).length, 1);
  });
});

test("sendMessage: a started answer returns its conversation", async () => {
  await withCreds(async () => {
    const { fetchFn, calls } = fakeFetchSequence([startedResponse("c2")]);
    const result = await sendMessage({ agentId: "a1", text: "hi", fetchFn });
    assert.equal(result.conversationId, "c2");
    assert.equal(calls.filter((c) => c.url.includes("/api/agents/chat/agents")).length, 1);
  });
});
