// sendMessage() posts one turn and surfaces any non-started answer as an error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendMessage, uploadFile } from "./client.mjs";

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

const uploadedResponse = (patch = {}) => ({
  ok: true,
  json: async () => ({ message: "File uploaded and processed successfully", file_id: "f-server", filepath: "/uploads/f", filename: "scan.pdf", type: "application/pdf", ...patch }),
});

test("uploadFile: a PDF is attached as the person's own message file to the voice's agent, on the files route, naming no destination", async () => {
  await withCreds(async () => {
    const { fetchFn, calls } = fakeFetchSequence([uploadedResponse()]);
    const record = await uploadFile({ agentId: "a1", name: "scan.pdf", type: "application/pdf", bytes: Buffer.from("%PDF"), fetchFn });
    const [upload] = calls.filter((c) => c.url.includes("/api/files"));
    assert.ok(upload.url.endsWith("/api/files"));
    const form = upload.init.body;
    assert.equal(form.get("agent_id"), "a1");
    assert.equal(form.get("message_file"), "true");
    assert.equal(form.get("endpoint"), "agents");
    assert.equal(form.get("tool_resource"), null);
    assert.equal(form.get("file").type, "application/pdf");
    assert.deepEqual(record, { file_id: "f-server", filepath: "/uploads/f", filename: "scan.pdf", type: "application/pdf", height: undefined, width: undefined });
  });
});

test("uploadFile: asText is the attach menu's Upload as Text, the context destination", async () => {
  await withCreds(async () => {
    const { fetchFn, calls } = fakeFetchSequence([uploadedResponse()]);
    await uploadFile({ agentId: "a1", name: "scan.pdf", type: "application/pdf", bytes: Buffer.from("%PDF"), asText: true, fetchFn });
    assert.equal(calls.find((c) => c.url.includes("/api/files")).init.body.get("tool_resource"), "context");
  });
});

test("uploadFile: a photo takes the image route with its size, as the composer sends it", async () => {
  await withCreds(async () => {
    const { fetchFn, calls } = fakeFetchSequence([uploadedResponse({ type: "image/webp", height: 480, width: 640 })]);
    const record = await uploadFile({ agentId: "a1", name: "form.jpg", type: "image/jpeg", bytes: Buffer.from("jpeg"), size: { width: 640, height: 480 }, fetchFn });
    const upload = calls.find((c) => c.url.includes("/api/files"));
    assert.ok(upload.url.endsWith("/api/files/images"));
    assert.equal(upload.init.body.get("width"), "640");
    assert.equal(upload.init.body.get("height"), "480");
    assert.equal(record.height, 480);
  });
});

test("uploadFile: a refused upload throws with what the head said", async () => {
  await withCreds(async () => {
    const { fetchFn } = fakeFetchSequence([{ ok: false, status: 400, json: async () => ({ message: "No text found in document" }) }]);
    await assert.rejects(uploadFile({ agentId: "a1", name: "scan.pdf", type: "application/pdf", bytes: Buffer.from("%PDF"), asText: true, fetchFn }), /uploadFile failed: 400.*No text found in document/);
  });
});

test("sendMessage: the files of a turn ride in the payload, and a turn without any carries none", async () => {
  await withCreds(async () => {
    const { fetchFn, calls } = fakeFetchSequence([startedResponse(), startedResponse()]);
    await sendMessage({ agentId: "a1", text: "hi", files: [{ file_id: "f1" }], fetchFn });
    await sendMessage({ agentId: "a1", text: "hi", fetchFn });
    const [withFiles, without] = calls.filter((c) => c.url.includes("/api/agents/chat/agents")).map((c) => JSON.parse(c.init.body));
    assert.deepEqual(withFiles.files, [{ file_id: "f1" }]);
    assert.equal("files" in without, false);
  });
});
