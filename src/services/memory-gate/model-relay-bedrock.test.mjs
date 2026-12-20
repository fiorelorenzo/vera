// The relay's Bedrock leg end to end: a call shaped as Hindsight's Anthropic provider sends it, through the relay's socket, reaches a stand-in for bedrock-runtime that recomputes the
// Signature Version 4 signature from what it received, signed with the short-lived credentials the secrets broker keeps, and the answer comes back in Anthropic's shape.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBedrockMessages } from "../../providers/bedrock-invoke.mjs";
import { stubAws } from "../../providers/aws.fixture.mjs";
import { startModelRelay } from "./model-relay.mjs";

// Built at run time so the secret scan does not read a test value as a key (AGENTS.md, "A secret-shaped literal").
const KEY = `hindsight-key-${"h".repeat(10)}`;
const MODEL = "eu.anthropic.claude-haiku-4-5-20251001-v1:0";
const PROVIDER = { id: "bedrock", kind: "bedrock", region: "eu-west-1", credential: "BEDROCK_AWS" };
const roleOf = () => ({ name: "vera-host", accessKeyId: `ASIA${randomBytes(8).toString("hex").toUpperCase()}`, secretAccessKey: randomBytes(30).toString("base64"), sessionToken: randomBytes(40).toString("base64") });
// What Hindsight 1.2.1's Anthropic provider sends to `messages.create` for a retain: the model it was given, system blocks with a cache marker, native structured output.
const HINDSIGHT_CALL = {
  model: MODEL,
  max_tokens: 64000,
  system: [{ type: "text", text: "Extract the facts of the conversation.", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: "The tenant moved to Turin in March." }],
  output_config: { format: { type: "json_schema", schema: { type: "object", properties: { facts: { type: "array", items: { type: "string" } } }, required: ["facts"] } } },
};

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

/** A relay on a socket of its own whose Bedrock leg is the real `createBedrockMessages` over the AWS stand-in and a broker file with `role`'s credentials. */
async function start({ aws, role, lifetimeMs = 15 * 60_000, empty = false }) {
  const dir = mkdtempSync(join(tmpdir(), "relay-bedrock-"));
  mkdirSync(join(dir, "broker"));
  if (!empty) writeFileSync(join(dir, "broker", "credentials.json"), JSON.stringify({ Version: 1, AccessKeyId: role.accessKeyId, SecretAccessKey: role.secretAccessKey, SessionToken: role.sessionToken, Expiration: new Date(Date.now() + lifetimeMs).toISOString() }));
  const bedrock = createBedrockMessages({ provider: PROVIDER, modelId: MODEL, fetchImpl: aws.fetch, aws: { dir: join(dir, "broker"), cache: new Map() } });
  const socket = join(dir, "model-relay.sock");
  const relay = await startModelRelay({ path: socket, plan: "bedrock", key: KEY, bedrock });
  cleanups.push(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return socket;
}

function post(socketPath, path, { headers = { "x-api-key": KEY }, body = HINDSIGHT_CALL } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

test("a Hindsight-shaped Messages call reaches Bedrock as InvokeModel, signed with the broker's short-lived credentials, and the answer is an Anthropic message", async () => {
  const role = roleOf();
  const answer = { id: "msg_01", type: "message", role: "assistant", model: MODEL, content: [{ type: "text", text: "{\"facts\":[\"The tenant moved to Turin in March.\"]}" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 31, output_tokens: 12, cache_read_input_tokens: 0 } };
  const aws = stubAws({ role, invoke: () => answer });
  const socket = await start({ aws, role });
  const res = await post(socket, "/v1/messages");
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, answer, "what the Anthropic SDK reads: id, type, content blocks, stop_reason and usage, as Bedrock sent them");
  assert.match(res.headers["content-type"], /application\/json/);
  // The stand-in recomputed the signature, so it was made over the request it received with the short-lived session credentials.
  assert.equal(aws.calls.bedrock.length, 1);
  const [call] = aws.calls.bedrock;
  assert.equal(call.operation, "invoke");
  assert.equal(call.url, `https://bedrock-runtime.eu-west-1.amazonaws.com/model/eu.anthropic.claude-haiku-4-5-20251001-v1%3A0/invoke`);
  assert.match(call.headers.authorization, new RegExp(`^AWS4-HMAC-SHA256 Credential=${role.accessKeyId}/\\d{8}/eu-west-1/bedrock/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, `));
  assert.equal(call.headers["x-amz-security-token"], role.sessionToken);
  assert.equal(aws.calls.imds.length, 0, "the broker's file is the credential: the instance role is not asked");
  assert.deepEqual(call.body.messages, HINDSIGHT_CALL.messages);
  assert.deepEqual(call.body.system, HINDSIGHT_CALL.system, "the cache marker goes through");
  assert.deepEqual(call.body.output_config, HINDSIGHT_CALL.output_config, "native structured output goes through");
  assert.equal(call.body.anthropic_version, "bedrock-2023-05-31");
  // Hindsight's own key, the SDK's version header and the model in the body never reach AWS.
  assert.ok(!JSON.stringify(call).includes(KEY));
  assert.equal(call.headers["anthropic-version"], undefined);
  assert.equal(call.body.model, undefined);
});

test("the model is the memory role's: Hindsight cannot name another one", async () => {
  const role = roleOf();
  const aws = stubAws({ role });
  const socket = await start({ aws, role });
  const res = await post(socket, "/v1/messages", { body: { ...HINDSIGHT_CALL, model: "eu.anthropic.claude-opus-4-1-20250805-v1:0" } });
  assert.equal(res.status, 200);
  assert.equal(aws.calls.bedrock[0].modelId, MODEL);
});

test("a wrong key, another path, a request that names no model and a stream are refused before AWS is asked", async () => {
  const role = roleOf();
  const aws = stubAws({ role });
  const socket = await start({ aws, role });
  const wrong = await post(socket, "/v1/messages", { headers: { "x-api-key": "not-it" } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.error.type, "authentication_error");
  assert.equal((await post(socket, "/v1/chat/completions")).status, 404, "Messages only: Bedrock's leg has no Chat Completions or Responses");
  assert.equal((await post(socket, "/v1/messages/batches")).status, 404);
  assert.equal((await post(socket, "/v1/messages", { body: { max_tokens: 5, messages: [] } })).status, 400);
  const stream = await post(socket, "/v1/messages", { body: { ...HINDSIGHT_CALL, stream: true } });
  assert.equal(stream.status, 400);
  assert.match(stream.json.error.message, /whole messages, not a stream/);
  assert.equal(aws.calls.bedrock.length, 0);
  assert.equal(aws.calls.imds.length, 0);
});

test("Bedrock's refusal is passed on as an Anthropic error with its status and wait, and a broker that has made no credentials is a 503 that names it, with no call made", async () => {
  const role = roleOf();
  const aws = stubAws({ role, invoke: () => new Response(JSON.stringify({ message: "Too many requests, please wait" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "5" } }) });
  const socket = await start({ aws, role });
  const throttled = await post(socket, "/v1/messages");
  assert.equal(throttled.status, 429);
  assert.deepEqual(throttled.json, { type: "error", error: { type: "rate_limit_error", message: "Bedrock answered 429: Too many requests, please wait" } });
  assert.equal(throttled.headers["retry-after"], "5");

  const bare = stubAws({ role });
  const noCredentials = await post(await start({ aws: bare, role, empty: true }), "/v1/messages");
  assert.equal(noCredentials.status, 503);
  assert.equal(noCredentials.json.error.type, "overloaded_error");
  assert.match(noCredentials.json.error.message, /secrets broker.*is the broker running/);
  const ended = await post(await start({ aws: bare, role, lifetimeMs: 30_000 }), "/v1/messages");
  assert.match(ended.json.error.message, /have ended and have not been made again/);
  assert.equal(bare.calls.bedrock.length, 0);
  assert.ok(![noCredentials, ended].some((r) => JSON.stringify(r).includes(role.secretAccessKey)));
});

test("credentials the endpoint does not accept are Bedrock's 403 in Anthropic's shape, which Hindsight does not retry", async () => {
  const role = roleOf();
  const socket = await start({ aws: stubAws({ role: roleOf() }), role });
  const res = await post(socket, "/v1/messages");
  assert.equal(res.status, 403);
  assert.equal(res.json.error.type, "permission_error");
  assert.match(res.json.error.message, /UnrecognizedClientException/);
});
