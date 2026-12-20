import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderCallError, createProviderClient } from "./provider-client.mjs";
import { stubAws } from "./aws.fixture.mjs";

// Every key is invented at run time; nothing leaves the process (the AWS stand-in is the `fetch`).
const roleOf = () => ({ name: "vera-host", accessKeyId: `ASIA${randomBytes(8).toString("hex").toUpperCase()}`, secretAccessKey: randomBytes(30).toString("base64"), sessionToken: randomBytes(40).toString("base64") });

const MODEL = "eu.anthropic.claude-sonnet-4-5-20250929-v1:0";
const PROVIDER = { id: "bedrock", kind: "bedrock", region: "eu-west-1", credential: null };
const ASK = [{ role: "user", content: "hi" }];
const TOOL = { name: "read_file", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };

/** A client whose AWS clock and cache are its own, so one test never sees another's credentials. */
const bedrock = (aws, { provider = PROVIDER, read = () => assert.fail("no credential is read"), now = Date.now, ...extra } = {}) =>
  createProviderClient({ provider, readCredential: read, fetchImpl: aws.fetch, aws: { cache: new Map(), now }, ...extra });

test("the instance role signs a Converse call: IMDSv2 first, then a request the endpoint verifies, with the answer mapped back", async () => {
  const role = roleOf();
  const aws = stubAws({ role });
  const client = bedrock(aws);
  const out = await client.call({ model: MODEL, system: "be brief", messages: ASK, maxTokens: 100 });
  assert.deepEqual(out.content, [{ type: "text", text: "ok" }]);
  assert.equal(out.stopReason, "end_turn");
  assert.deepEqual(out.usage, { inputTokens: 3, outputTokens: 1 });
  // IMDSv2: a token with a time to live, then the role name and its credentials, each with the token.
  assert.deepEqual(aws.calls.imds.map((call) => `${call.method} ${call.path}`), ["PUT /latest/api/token", "GET /latest/meta-data/iam/security-credentials/", `GET /latest/meta-data/iam/security-credentials/${role.name}`]);
  // The endpoint accepted the signature (it recomputed it from the received request), and what it received is Converse.
  const [call] = aws.calls.bedrock;
  assert.equal(call.url, "https://bedrock-runtime.eu-west-1.amazonaws.com/model/eu.anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse");
  assert.equal(call.modelId, MODEL);
  assert.deepEqual(call.body, { messages: [{ role: "user", content: [{ text: "hi" }] }], system: [{ text: "be brief" }], inferenceConfig: { maxTokens: 100 } });
  assert.equal(call.headers["x-amz-security-token"], role.sessionToken);
  assert.equal(call.headers["x-api-key"], undefined);
  // A second call reuses the role's credentials: no more metadata requests.
  await client.call({ model: MODEL, messages: ASK });
  assert.equal(aws.calls.imds.length, 3);
});

test("tools and tool results map to Converse and back: a forced tool, a tool round, and a tool_use answer", async () => {
  const aws = stubAws({
    role: roleOf(),
    converse: ({ body }) =>
      body.messages.length === 1
        ? { output: { message: { role: "assistant", content: [{ text: "Reading." }, { toolUse: { toolUseId: "tooluse_1", name: "read_file", input: { path: "a.txt" } } }] } }, stopReason: "tool_use", usage: { inputTokens: 10, outputTokens: 4 } }
        : { output: { message: { role: "assistant", content: [{ text: "It says hello." }] } }, stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 5 } },
  });
  const client = bedrock(aws);
  const first = await client.call({ model: MODEL, messages: [{ role: "user", content: "read it" }], tools: [TOOL], toolChoice: "read_file" });
  assert.deepEqual(aws.calls.bedrock[0].body.toolConfig, {
    tools: [{ toolSpec: { name: "read_file", description: "Read a file", inputSchema: { json: TOOL.input_schema } } }],
    toolChoice: { tool: { name: "read_file" } },
  });
  assert.equal(first.stopReason, "tool_use");
  assert.deepEqual(first.content, [{ type: "text", text: "Reading." }, { type: "tool_use", id: "tooluse_1", name: "read_file", input: { path: "a.txt" } }]);

  const thread = [
    { role: "user", content: "read it" },
    { role: "assistant", content: first.content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "tooluse_1", content: "hello" }, { type: "tool_result", tool_use_id: "tooluse_2", content: [{ type: "text", text: "boom" }], is_error: true }] },
  ];
  const second = await client.call({ model: MODEL, messages: thread, tools: [TOOL] });
  assert.deepEqual(aws.calls.bedrock[1].body.messages, [
    { role: "user", content: [{ text: "read it" }] },
    { role: "assistant", content: [{ text: "Reading." }, { toolUse: { toolUseId: "tooluse_1", name: "read_file", input: { path: "a.txt" } } }] },
    { role: "user", content: [{ toolResult: { toolUseId: "tooluse_1", content: [{ text: "hello" }], status: "success" } }, { toolResult: { toolUseId: "tooluse_2", content: [{ text: "boom" }], status: "error" } }] },
  ]);
  assert.equal(aws.calls.bedrock[1].body.toolConfig.toolChoice, undefined, "no tool is forced when none is asked");
  assert.equal(second.stopReason, "end_turn");
});

/** The file the secrets broker keeps for the head (`credential_process` JSON), in a directory of its own, with the credentials of `role` ending `lifetimeMs` from `now`. */
function brokerFile(role, { now = Date.now(), lifetimeMs = 15 * 60_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bedrock-broker-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ Version: 1, AccessKeyId: role.accessKeyId, SecretAccessKey: role.secretAccessKey, SessionToken: role.sessionToken, Expiration: new Date(now + lifetimeMs).toISOString() }));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a provider with an `aws` credential signs with the broker's short-lived credentials, read at each call; the long key is never opened, and the instance role is not asked", async () => {
  const role = roleOf();
  const aws = stubAws({ role });
  const file = brokerFile(role);
  try {
    const client = bedrock(aws, { provider: { ...PROVIDER, credential: "BEDROCK_AWS" }, aws: { dir: file.dir } });
    await client.call({ model: MODEL, messages: ASK });
    await client.call({ model: MODEL, messages: ASK });
    assert.equal(aws.calls.bedrock.length, 2);
    assert.equal(aws.calls.imds.length, 0);
    assert.equal(aws.calls.bedrock[0].headers["x-amz-security-token"], role.sessionToken);
    // The broker made new credentials: the next call signs with them.
    const next = { ...roleOf(), name: role.name };
    const aws2 = stubAws({ role: next });
    writeFileSync(join(file.dir, "credentials.json"), JSON.stringify({ Version: 1, AccessKeyId: next.accessKeyId, SecretAccessKey: next.secretAccessKey, SessionToken: next.sessionToken, Expiration: new Date(Date.now() + 900_000).toISOString() }));
    await bedrock(aws2, { provider: { ...PROVIDER, credential: "BEDROCK_AWS" }, aws: { dir: file.dir } }).call({ model: MODEL, messages: ASK });
    assert.match(aws2.calls.bedrock[0].headers.authorization, new RegExp(`Credential=${next.accessKeyId}/`));
  } finally {
    file.done();
  }
});

test("the broker's file missing, ended or not a credential is said, with no call made", async () => {
  const role = roleOf();
  const aws = stubAws({ role });
  const provider = { ...PROVIDER, credential: "BEDROCK_AWS" };
  const none = mkdtempSync(join(tmpdir(), "bedrock-broker-empty-"));
  const ended = brokerFile(role, { lifetimeMs: 30_000 });
  const broken = brokerFile(role);
  try {
    await assert.rejects(bedrock(aws, { provider, aws: { dir: none } }).call({ model: MODEL, messages: ASK }), (err) => err instanceof ProviderCallError && /secrets broker.*ENOENT.*is the broker running/.test(err.message));
    await assert.rejects(bedrock(aws, { provider, aws: { dir: ended.dir } }).call({ model: MODEL, messages: ASK }), /have ended and have not been made again/);
    writeFileSync(join(broken.dir, "credentials.json"), "{}");
    await assert.rejects(bedrock(aws, { provider, aws: { dir: broken.dir } }).call({ model: MODEL, messages: ASK }), /not in the shape of a credential_process answer/);
    assert.equal(aws.calls.bedrock.length, 0);
  } finally {
    rmSync(none, { recursive: true, force: true });
    ended.done();
    broken.done();
  }
});

test("a metadata service that did not answer is not asked again for 30 seconds, and the host is told what to do", async () => {
  let asked = 0;
  let clock = Date.parse("2026-12-20T10:00:00Z");
  const offHost = async () => {
    asked += 1;
    throw Object.assign(new Error("fetch failed"), { name: "TimeoutError" });
  };
  const client = createProviderClient({ provider: PROVIDER, readCredential: () => assert.fail("none"), fetchImpl: offHost, aws: { cache: new Map(), now: () => clock } });
  for (let i = 0; i < 3; i += 1) await assert.rejects(client.call({ model: MODEL, messages: ASK }), /instance role could not be read.*give the bedrock provider a credential/);
  assert.equal(asked, 1, "one probe for three calls");
  clock += 31_000;
  await assert.rejects(client.call({ model: MODEL, messages: ASK }), /did not answer in time/);
  assert.equal(asked, 2);
});

test("getting credentials is part of the call's timeout: a metadata service that never answers ends the call at its timeout", async () => {
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  const client = createProviderClient({ provider: PROVIDER, readCredential: () => assert.fail("none"), fetchImpl: hang, aws: { cache: new Map() } });
  const started = Date.now();
  await assert.rejects(client.call({ model: MODEL, messages: ASK, timeoutMs: 50 }), /did not answer in time/);
  assert.ok(Date.now() - started < 1_000, "ended by the call's timeout, not the metadata service's two seconds");
});

test("a model id with a colon, and an application inference profile ARN in its place, are signed the way AWS verifies them; a guardrail rides along", async () => {
  const aws = stubAws({ role: roleOf() });
  const arn = "arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/abc123def456";
  const provider = { ...PROVIDER, inferenceProfileArn: arn, guardrail: { id: "gr-1", version: "3", trace: true } };
  await bedrock(aws, { provider }).call({ model: MODEL, messages: ASK });
  const [call] = aws.calls.bedrock;
  assert.equal(call.modelId, arn, "the ARN is the model id on the wire, as the head sends it");
  assert.match(call.url, /\/model\/arn%3Aaws%3Abedrock%3Aeu-west-1%3A123456789012%3Aapplication-inference-profile%2Fabc123def456\/converse$/);
  assert.deepEqual(call.body.guardrailConfig, { guardrailIdentifier: "gr-1", guardrailVersion: "3", trace: "enabled" });
});

test("an image block is sent as Converse bytes; a block Bedrock has no shape for is refused before anything is sent", async () => {
  const aws = stubAws({ role: roleOf() });
  const client = bedrock(aws);
  await client.call({ model: MODEL, messages: [{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }] }] });
  assert.deepEqual(aws.calls.bedrock[0].body.messages[0].content, [{ text: "what is this" }, { image: { format: "png", source: { bytes: "iVBORw0KGgo=" } } }]);
  await assert.rejects(client.call({ model: MODEL, messages: [{ role: "user", content: [{ type: "document", source: {} }] }] }), (err) => err instanceof ProviderCallError && /"document" block cannot be sent to Bedrock/.test(err.message));
  assert.equal(aws.calls.bedrock.length, 1);
});

test("the stop reasons map to the client's: a cut answer is max_tokens, a refusal by a guardrail is said as it is", async () => {
  const reply = (stopReason, text = "x") => ({ output: { message: { role: "assistant", content: [{ text }] } }, stopReason, usage: {} });
  for (const [stopReason, expected] of [["max_tokens", "max_tokens"], ["stop_sequence", "end_turn"], ["guardrail_intervened", "guardrail_intervened"], ["content_filtered", "content_filtered"]]) {
    const aws = stubAws({ role: roleOf(), converse: () => reply(stopReason) });
    assert.equal((await bedrock(aws).call({ model: MODEL, messages: ASK })).stopReason, expected);
  }
});

test("an answer of an error status is a ProviderCallError with AWS's message and no key; a call that outlasts its timeout is a timeout", async () => {
  const role = roleOf();
  const aws = stubAws({ role, converse: () => new Response(JSON.stringify({ message: `ValidationException: the model ${role.secretAccessKey} is not available` }), { status: 400 }) });
  await assert.rejects(bedrock(aws).call({ model: MODEL, messages: ASK }), (err) => err instanceof ProviderCallError && err.status === 400 && /ValidationException/.test(err.message) && !err.message.includes(role.secretAccessKey) && /\[key\]/.test(err.message));

  const slow = { ...stubAws({ role }) };
  const fetchImpl = (url, init) => (new URL(url).host.startsWith("bedrock-runtime.") ? new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))) : slow.fetch(url, init));
  const client = createProviderClient({ provider: PROVIDER, readCredential: () => assert.fail("none"), fetchImpl, aws: { cache: new Map() } });
  await assert.rejects(client.call({ model: MODEL, messages: ASK, timeoutMs: 30 }), /timed out/);
});

test("what cannot be signed is said, never sent: a region that is not one, a web search, no instance role", async () => {
  const aws = stubAws({ role: roleOf() });
  await assert.rejects(bedrock(aws, { provider: { ...PROVIDER, region: "eu" } }).call({ model: MODEL, messages: ASK }), /"eu" is not an AWS region such as eu-west-1/);
  await assert.rejects(bedrock(aws).call({ model: MODEL, messages: ASK, webSearch: { maxUses: 1 } }), /\(bedrock\) has no native web search tool/);
  assert.equal(aws.calls.bedrock.length, 0);

  const bare = stubAws();
  await assert.rejects(bedrock(bare).call({ model: MODEL, messages: ASK }), (err) => err instanceof ProviderCallError && /this instance has no role.*give the bedrock provider a credential/.test(err.message));
});

test("a request the endpoint's own check would refuse is refused by the stand-in too: a tampered body", async () => {
  const role = roleOf();
  const aws = stubAws({ role });
  const tamper = (url, init) => aws.fetch(url, new URL(url).host.startsWith("bedrock-runtime.") ? { ...init, body: init.body.replace("hi", "ho") } : init);
  const client = createProviderClient({ provider: PROVIDER, readCredential: () => assert.fail("none"), fetchImpl: tamper, aws: { cache: new Map() } });
  await assert.rejects(client.call({ model: MODEL, messages: ASK }), (err) => err.status === 403 && /InvalidSignatureException/.test(err.message));
});
