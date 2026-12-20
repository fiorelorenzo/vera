import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBedrockMessages, isAnthropicBedrockModel } from "./bedrock-invoke.mjs";
import { stubAws } from "./aws.fixture.mjs";

// Every key is invented at run time; nothing leaves the process (the AWS stand-in is the `fetch`, and it recomputes the signature from what it received).
const roleOf = () => ({ name: "vera-host", accessKeyId: `ASIA${randomBytes(8).toString("hex").toUpperCase()}`, secretAccessKey: randomBytes(30).toString("base64"), sessionToken: randomBytes(40).toString("base64") });

const MODEL = "eu.anthropic.claude-haiku-4-5-20251001-v1:0";
const PROVIDER = { id: "bedrock", kind: "bedrock", region: "eu-west-1", credential: "BEDROCK_AWS" };
// A body as Hindsight's Anthropic provider sends it: system blocks with cache markers, native structured output, no stream.
const HINDSIGHT_BODY = {
  model: MODEL,
  max_tokens: 64000,
  system: [{ type: "text", text: "Extract facts.", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: "The tenant moved to Turin in March." }],
  output_config: { format: { type: "json_schema", schema: { type: "object", properties: { facts: { type: "array", items: { type: "string" } } }, required: ["facts"] } } },
};

/** The file the secrets broker keeps (`credential_process` JSON) with the credentials of `role`. */
function brokerFile(role, { lifetimeMs = 15 * 60_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bedrock-invoke-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ Version: 1, AccessKeyId: role.accessKeyId, SecretAccessKey: role.secretAccessKey, SessionToken: role.sessionToken, Expiration: new Date(Date.now() + lifetimeMs).toISOString() }));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const invoker = (aws, dir, { provider = PROVIDER, ...extra } = {}) => createBedrockMessages({ provider, modelId: MODEL, fetchImpl: aws.fetch, aws: { dir, cache: new Map() }, ...extra });

test("only an Anthropic model takes a Messages body: a bare id, a geographic profile, and not another family", () => {
  assert.ok(isAnthropicBedrockModel("anthropic.claude-3-haiku-20240307-v1:0"));
  assert.ok(isAnthropicBedrockModel(MODEL));
  assert.ok(isAnthropicBedrockModel("us.anthropic.claude-sonnet-4-5-20250929-v1:0"));
  assert.ok(!isAnthropicBedrockModel("amazon.nova-lite-v1:0"));
  assert.ok(!isAnthropicBedrockModel("eu.meta.llama3-2-3b-instruct-v1:0"));
  assert.ok(!isAnthropicBedrockModel("claude-haiku-4-5"));
});

test("a Messages call is InvokeModel signed with the broker's short-lived credentials: the body goes as it is, the model moves to the URL, and the answer is a message", async () => {
  const role = roleOf();
  const aws = stubAws({ role });
  const file = brokerFile(role);
  try {
    const out = await invoker(aws, file.dir)({ body: HINDSIGHT_BODY, headers: { "anthropic-version": "2023-06-01", "x-api-key": "hindsight-key" } });
    assert.equal(out.status, 200);
    assert.equal(out.json.type, "message");
    assert.deepEqual(out.json.content, [{ type: "text", text: "ok" }]);
    assert.equal(aws.calls.imds.length, 0, "the instance role is not asked when the provider has a credential");
    const [call] = aws.calls.bedrock;
    assert.equal(call.operation, "invoke");
    assert.equal(call.url, "https://bedrock-runtime.eu-west-1.amazonaws.com/model/eu.anthropic.claude-haiku-4-5-20251001-v1%3A0/invoke");
    assert.equal(call.headers["x-amz-security-token"], role.sessionToken);
    const { model, ...rest } = HINDSIGHT_BODY;
    assert.deepEqual(call.body, { ...rest, anthropic_version: "bedrock-2023-05-31" }, "structured output and the cache markers go through; the version is Bedrock's");
    assert.equal(call.body.model, undefined);
    assert.ok(!JSON.stringify(call).includes("hindsight-key"), "the caller's own key never reaches AWS");
    assert.equal(model, MODEL);
  } finally {
    file.done();
  }
});

test("the instance role signs it when the provider names no credential, and an application inference profile takes the model's place", async () => {
  const role = roleOf();
  const aws = stubAws({ role });
  const arn = "arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/abc123";
  const out = await invoker(aws, undefined, { provider: { ...PROVIDER, credential: null, inferenceProfileArn: arn } })({ body: HINDSIGHT_BODY });
  assert.equal(out.status, 200);
  assert.equal(aws.calls.imds.length, 3, "IMDSv2: a token, the role, its credentials");
  assert.equal(aws.calls.bedrock[0].modelId, arn, "the call is signed for the profile's path, `/` and `:` encoded");
});

test("a guardrail of the provider is applied on every call as signed headers, and a beta Hindsight asks for goes in the body", async () => {
  const role = roleOf();
  const aws = stubAws({ role });
  const file = brokerFile(role);
  try {
    await invoker(aws, file.dir, { provider: { ...PROVIDER, guardrail: { id: "gr-1", version: "3", trace: true } } })({ body: HINDSIGHT_BODY, headers: { "anthropic-beta": "context-1m-2025-08-07, other-beta" } });
    const [call] = aws.calls.bedrock;
    assert.equal(call.headers["x-amzn-bedrock-guardrailidentifier"], "gr-1");
    assert.equal(call.headers["x-amzn-bedrock-guardrailversion"], "3");
    assert.equal(call.headers["x-amzn-bedrock-trace"], "ENABLED");
    assert.deepEqual(call.body.anthropic_beta, ["context-1m-2025-08-07", "other-beta"]);
  } finally {
    file.done();
  }
});

test("Bedrock's refusals come back in Anthropic's error shape with the status, so Hindsight's own retry and fallback rules apply; a key never rides in one", async () => {
  const role = roleOf();
  const file = brokerFile(role);
  const answers = [
    [400, "output_config: Extra inputs are not permitted"],
    [429, "Too many requests"],
    [403, `denied for ${role.sessionToken}`],
    [503, "busy"],
  ];
  try {
    const aws = stubAws({
      role,
      invoke: () => {
        const [status, message] = answers.shift();
        return new Response(JSON.stringify({ message }), { status, headers: { "content-type": "application/json", "retry-after": "7" } });
      },
    });
    const send = invoker(aws, file.dir);
    const got = [];
    for (let i = 0; i < 4; i += 1) got.push(await send({ body: HINDSIGHT_BODY }));
    assert.deepEqual(got.map((a) => [a.status, a.json.type, a.json.error.type]), [[400, "error", "invalid_request_error"], [429, "error", "rate_limit_error"], [403, "error", "permission_error"], [503, "error", "overloaded_error"]]);
    assert.match(got[0].json.error.message, /output_config/, "Hindsight falls back to the schema in the prompt when the message names output_config");
    assert.equal(got[1].retryAfter, "7");
    assert.ok(!JSON.stringify(got[2]).includes(role.sessionToken));
    assert.match(got[2].json.error.message, /\[key\]/);
  } finally {
    file.done();
  }
});

test("credentials that cannot be had are a 503 that says why, with no call made; an unreachable or silent Bedrock is a 502 or a 504; a body that is no message is a 502", async () => {
  const role = roleOf();
  const aws = stubAws({ role });
  const empty = mkdtempSync(join(tmpdir(), "bedrock-invoke-none-"));
  const ended = brokerFile(role, { lifetimeMs: 30_000 });
  const live = brokerFile(role);
  try {
    const noFile = await invoker(aws, empty)({ body: HINDSIGHT_BODY });
    assert.equal(noFile.status, 503);
    assert.match(noFile.json.error.message, /secrets broker.*is the broker running/);
    const old = await invoker(aws, ended.dir)({ body: HINDSIGHT_BODY });
    assert.match(old.json.error.message, /have ended and have not been made again/);
    assert.equal(aws.calls.bedrock.length, 0);
    const down = await createBedrockMessages({ provider: PROVIDER, modelId: MODEL, fetchImpl: async () => { throw new Error(`connect ECONNREFUSED ${role.secretAccessKey}`); }, aws: { dir: live.dir } })({ body: HINDSIGHT_BODY });
    assert.equal(down.status, 502);
    assert.ok(!JSON.stringify(down).includes(role.secretAccessKey));
    const slow = await createBedrockMessages({ provider: PROVIDER, modelId: MODEL, timeoutMs: 20, fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))), aws: { dir: live.dir } })({ body: HINDSIGHT_BODY });
    assert.equal(slow.status, 504);
    const odd = await invoker(stubAws({ role, invoke: () => ({ unexpected: true }) }), live.dir)({ body: HINDSIGHT_BODY });
    assert.equal(odd.status, 502);
    const region = await invoker(aws, live.dir, { provider: { ...PROVIDER, region: "eu" } })({ body: HINDSIGHT_BODY });
    assert.equal(region.status, 500);
    assert.match(region.json.error.message, /"eu" is not an AWS region/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
    ended.done();
    live.done();
  }
});
