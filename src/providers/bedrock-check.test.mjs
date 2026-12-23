// The Bedrock model check against a local stand-in that answers in AWS's own error shapes (the `x-amzn-errortype` header and a `message`), for Bedrock and STS. Nothing leaves the
// process and every key, account and model id is invented.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BEDROCK_CREDENTIALS_FILE, bedrockCredentialsDir } from "../secrets/bedrock-credentials.mjs";
import { checkBedrockAnswers } from "../cli/lib/doctor.mjs";
import { createBedrockTest } from "../services/settings/model-test.mjs";
import { checkBedrockModels } from "./bedrock-check.mjs";

const home = mkdtempSync(join(tmpdir(), "bedrock-check-"));
after(() => rmSync(home, { recursive: true, force: true }));
const dir = bedrockCredentialsDir(home, "acme");
const SECRET = "invented-secret-access-key";
const ARN = "arn:aws:sts::123456789012:assumed-role/acme-bedrock/vera";
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, BEDROCK_CREDENTIALS_FILE), JSON.stringify({ Version: 1, AccessKeyId: "ASIAEXAMPLE", SecretAccessKey: SECRET, SessionToken: "invented-session-token", Expiration: new Date(Date.now() + 3_600_000).toISOString() }));

const provider = { id: "bedrock", kind: "bedrock", region: "eu-west-1", credential: "AWS_BEDROCK" };
const MODEL = "eu.anthropic.claude-haiku-4-5-20251001-v1:0";

const ok = () => Response.json({ output: { message: { role: "assistant", content: [{ text: "p" }] } }, stopReason: "max_tokens", usage: { inputTokens: 1, outputTokens: 1 } });
const awsError = (status, type, message) => () => new Response(JSON.stringify({ message }), { status, headers: { "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/com.amazon.bedrock/` } });
const invalidModel = awsError(400, "ValidationException", "The provided model identifier is invalid.");

/** Bedrock answers by model id through `answer`; STS says who is calling. */
function double(answer = ok) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { host, pathname } = new URL(url);
    calls.push({ host, pathname, init });
    if (host.startsWith("sts.")) return new Response(`<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>${ARN}</Arn><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`);
    return answer(decodeURIComponent(pathname.split("/")[2]), init);
  };
  return { fetchImpl, calls };
}

const check = (answer, over = {}) => checkBedrockModels({ provider: { ...provider, ...over.provider }, modelIds: over.modelIds ?? [MODEL], fetchImpl: double(answer).fetchImpl, aws: { dir }, timeoutMs: over.timeoutMs });

test("a model that answers passes, with its region, latency and the caller STS names, on one one-token call", async () => {
  const aws = double();
  const got = await checkBedrockModels({ provider, modelIds: [MODEL, "eu.amazon.nova-micro-v1:0"], fetchImpl: aws.fetchImpl, aws: { dir } });
  assert.equal(got.region, "eu-west-1");
  assert.deepEqual(got.identity, { arn: ARN, account: "123456789012" });
  assert.deepEqual(got.models.map((m) => m.ok), [true, true]);
  assert.ok(Number.isInteger(got.models[0].latencyMs));
  const bedrock = aws.calls.filter((c) => c.host === "bedrock-runtime.eu-west-1.amazonaws.com");
  assert.equal(bedrock.length, 2);
  assert.equal(JSON.parse(bedrock[0].init.body).inferenceConfig.maxTokens, 1);
  const sts = aws.calls.find((c) => c.host === "sts.eu-west-1.amazonaws.com");
  assert.equal(sts.init.headers["x-amz-security-token"], "invented-session-token");
});

test("each way AWS refuses is its own failure, in our words", async () => {
  const cases = [
    ["access_denied", awsError(403, "AccessDeniedException", `User: ${ARN} is not authorized to perform: bedrock:InvokeModel`), /bedrock:InvokeModel/],
    ["access_denied", awsError(403, "AccessDeniedException", "You don't have access to the model with the specified model ID."), /Model access/],
    ["unknown_model", invalidModel, /does not know "eu\./],
    ["wrong_region", awsError(400, "ValidationException", "The model is not supported in this region."), /not offered in eu-west-1/],
    ["expired", awsError(403, "ExpiredTokenException", "The security token included in the request is expired"), /expired/],
    ["bad_credential", awsError(403, "UnrecognizedClientException", "The security token included in the request is invalid."), /does not accept the credentials/],
    ["needs_profile", awsError(400, "ValidationException", "Invocation of model ID with on-demand throughput isn't supported."), /inference profile/],
    ["rate_limited", awsError(429, "ThrottlingException", "Too many requests"), /too many/],
    ["server", awsError(503, "ServiceUnavailableException", `echo ${SECRET}`), /503/],
  ];
  for (const [code, answer, reason] of cases) {
    const [model] = (await check(answer)).models;
    assert.equal(model.code, code);
    assert.match(model.reason, reason, code);
    assert.doesNotMatch(model.reason, new RegExp(SECRET));
  }
});

test("a region the model id cannot be called from, a region with no endpoint and a region that is no region are wrong_region", async () => {
  const [us] = (await check(invalidModel, { provider: { region: "us-east-1" } })).models;
  assert.equal(us.code, "wrong_region");
  assert.match(us.reason, /EU inference profile.*us-east-1/);
  const nowhere = await check(() => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })), { provider: { region: "eu-north-9" } });
  assert.equal(nowhere.models[0].code, "wrong_region");
  assert.equal((await check(ok, { provider: { region: "eu" } })).models[0].code, "wrong_region");
});

test("a call that is not answered ends at the deadline as a timeout", async () => {
  const [model] = (await check((_id, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))), { timeoutMs: 50 })).models;
  assert.equal(model.code, "timeout");
});

test("credentials that cannot be had are said, and nothing is sent to Bedrock", async () => {
  const aws = double();
  const got = await checkBedrockModels({ provider, modelIds: [MODEL], fetchImpl: aws.fetchImpl, aws: { dir: join(home, "none") } });
  assert.equal(got.models[0].code, "no_credential");
  assert.match(got.models[0].reason, /secrets broker/);
  assert.ok(got.identity.reason);
  assert.equal(aws.calls.length, 0);
});

const tenant = { id: "acme", voices: [{ id: "vera", model: `bedrock/${MODEL}` }, { id: "other", model: "bedrock/eu.example.missing-v1:0" }], models: { providers: [{ id: "bedrock", kind: "bedrock", region: "eu-west-1", credential: "AWS_BEDROCK", models: [{ id: MODEL }, { id: "eu.example.missing-v1:0" }] }] } };

test("doctor has a row for each model: pass, fail, and a warning for what will pass", async () => {
  const rows = await checkBedrockAnswers(tenant, { svcHome: home, fetchImpl: double((id) => (id === MODEL ? ok() : invalidModel())).fetchImpl });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [[`bedrock-model ${MODEL}`, "pass"], ["bedrock-model eu.example.missing-v1:0", "fail"]]);
  assert.match(rows[0].reason, /^eu-west-1, \d+ ms, as assumed-role\/acme-bedrock\/vera$/);
  assert.doesNotMatch(JSON.stringify(rows), /123456789012/);
  assert.equal(rows[1].code, "unknown_model");
  const busy = await checkBedrockAnswers(tenant, { svcHome: home, fetchImpl: double(awsError(429, "ThrottlingException", "slow down")).fetchImpl });
  assert.deepEqual(busy.map((r) => r.status), ["warn", "warn"]);
  assert.equal((await checkBedrockAnswers(tenant, { offline: true }))[0].status, "skipped");
});

test("doctor only warns for what passes by itself and for a model nothing uses", async () => {
  const statuses = async (answer, over = tenant) => (await checkBedrockAnswers(over, { svcHome: home, fetchImpl: double(answer).fetchImpl, timeoutMs: 100 })).map((r) => r.status);
  const hang = (_id, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  const down = () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));
  for (const answer of [hang, down, awsError(408, "ModelTimeoutException", "slow"), awsError(424, "ModelErrorException", "broke")]) assert.deepEqual(await statuses(answer), ["warn", "warn"]);
  const denied = awsError(403, "AccessDeniedException", "not authorized");
  assert.deepEqual(await statuses(denied), ["fail", "fail"]);
  assert.deepEqual(await statuses(denied, { ...tenant, voices: tenant.voices.slice(0, 1) }), ["fail", "warn"]);
});

test("the Settings test is ok only when every model answered, and says each one", async () => {
  const run = createBedrockTest({ fetchImpl: double((id) => (id === MODEL ? ok() : invalidModel())).fetchImpl });
  const answer = await run({ provider, modelIds: [MODEL, "eu.example.missing-v1:0"], dir });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, "unknown_model");
  assert.equal(answer.identity, ARN);
  assert.equal(answer.region, "eu-west-1");
  assert.deepEqual(answer.checks.map((c) => c.ok), [true, false]);
});
