import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ProviderCallError, createProviderClient } from "./provider-client.mjs";
import { stubAws } from "./aws.fixture.mjs";

// Every key is invented at run time; nothing leaves the process (the AWS stand-in is the `fetch`).
const iamKey = () => ({ accessKeyId: `AKIA${randomBytes(8).toString("hex").toUpperCase()}`, secretAccessKey: randomBytes(30).toString("base64") });
const awsValue = (key, extra = "") => `accessKeyId=${key.accessKeyId}\nsecretAccessKey=${key.secretAccessKey}\nregion=eu-west-1\n${extra}`;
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

test("an `aws` credential is exchanged with STS once, the session signs the call with its token, and a new one is made only when the first is nearly over", async () => {
  const key = iamKey();
  const aws = stubAws({ keys: new Map([[key.accessKeyId, key.secretAccessKey]]) });
  let clock = Date.parse("2026-12-20T10:00:00Z");
  const reads = [];
  const client = bedrock(aws, { provider: { ...PROVIDER, credential: "BEDROCK_AWS" }, read: (name) => (reads.push(name), awsValue(key)), now: () => clock });
  await client.call({ model: MODEL, messages: ASK });
  await client.call({ model: MODEL, messages: ASK });
  assert.deepEqual(reads, ["BEDROCK_AWS", "BEDROCK_AWS"], "the credential is read at each call, never cached");
  assert.equal(aws.calls.sts.length, 1);
  assert.equal(aws.calls.imds.length, 0, "an instance role is not asked for when the provider has a credential");
  assert.match(aws.calls.sts[0].headers.authorization, new RegExp(`Credential=${key.accessKeyId}/`));
  assert.equal(aws.calls.bedrock.length, 2);
  assert.match(aws.calls.bedrock[0].headers.authorization, /Credential=ASIASTUB1\//);
  assert.equal(aws.calls.bedrock[0].headers["x-amz-security-token"], "stub-token-1");
  clock += 15 * 60_000 - 30_000; // 30 s left of the 15 minutes: under the minute's margin
  await client.call({ model: MODEL, messages: ASK });
  assert.equal(aws.calls.sts.length, 2);
  assert.match(aws.calls.bedrock[2].headers.authorization, /Credential=ASIASTUB2\//);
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

test("what cannot be signed is said, never sent: a region that is not one, a web search, no instance role, a credential that is not an aws value, a refused exchange", async () => {
  const aws = stubAws({ role: roleOf() });
  await assert.rejects(bedrock(aws, { provider: { ...PROVIDER, region: "eu" } }).call({ model: MODEL, messages: ASK }), /"eu" is not an AWS region such as eu-west-1/);
  await assert.rejects(bedrock(aws).call({ model: MODEL, messages: ASK, webSearch: { maxUses: 1 } }), /\(bedrock\) has no native web search tool/);
  assert.equal(aws.calls.bedrock.length, 0);

  const bare = stubAws();
  await assert.rejects(bedrock(bare).call({ model: MODEL, messages: ASK }), (err) => err instanceof ProviderCallError && /this instance has no role.*give the bedrock provider a credential/.test(err.message));
  const offHost = createProviderClient({ provider: PROVIDER, readCredential: () => assert.fail("none"), fetchImpl: async () => { throw Object.assign(new Error("fetch failed"), { name: "TimeoutError" }); }, aws: { cache: new Map() } });
  await assert.rejects(offHost.call({ model: MODEL, messages: ASK }), /the metadata service did not answer/);

  const key = iamKey();
  const wrongValue = bedrock(bare, { provider: { ...PROVIDER, credential: "BEDROCK_AWS" }, read: () => `accessKeyId=${key.accessKeyId}\nsecretAccessKey=short` });
  await assert.rejects(wrongValue.call({ model: MODEL, messages: ASK }), (err) => /secretAccessKey is the IAM secret access key/.test(err.message) && !err.message.includes(key.accessKeyId));
  const refused = bedrock(stubAws(), { provider: { ...PROVIDER, credential: "BEDROCK_AWS" }, read: () => awsValue(key) });
  await assert.rejects(refused.call({ model: MODEL, messages: ASK }), (err) => /AWS did not make credentials/.test(err.message) && /InvalidClientTokenId/.test(err.message) && !err.message.includes(key.secretAccessKey));
});

test("a request the endpoint's own check would refuse is refused by the stand-in too: a tampered body", async () => {
  const role = roleOf();
  const aws = stubAws({ role });
  const tamper = (url, init) => aws.fetch(url, new URL(url).host.startsWith("bedrock-runtime.") ? { ...init, body: init.body.replace("hi", "ho") } : init);
  const client = createProviderClient({ provider: PROVIDER, readCredential: () => assert.fail("none"), fetchImpl: tamper, aws: { cache: new Map() } });
  await assert.rejects(client.call({ model: MODEL, messages: ASK }), (err) => err.status === 403 && /InvalidSignatureException/.test(err.message));
});
