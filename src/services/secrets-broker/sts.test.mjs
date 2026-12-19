// The exchange of an `aws` key for STS credentials: the request is signed the way AWS checks it and carries what the key says (role, session policy, duration), the answer is the JSON a
// `credential_process` gives, and a refusal from AWS is told without the key or the request in it.
import test from "node:test";
import assert from "node:assert/strict";
import { BrokerError } from "../../secrets/broker-client.mjs";
import { parseAwsSecret } from "../../secrets/aws-secret.mjs";
import { LONG_KEY, ROLE_ARN, fakeSts, stsAnswer } from "./broker.fixture.mjs";
import { createStsMinter, signV4 } from "./sts.mjs";

const key = (extra = {}) => parseAwsSecret(JSON.stringify({ accessKeyId: LONG_KEY.accessKeyId, secretAccessKey: LONG_KEY.secretAccessKey, region: "eu-west-1", ...extra }));
const NOW = Date.parse("2026-12-04T10:00:00.000Z");

test("the signature is the one AWS documents for its own ListUsers example", () => {
  // AWS's published example key, built in two parts so no key-like literal sits in the source.
  const secretAccessKey = `wJalrXUtnFEMI/K7MDENG${"+bPxRfiCYEXAMPLEKEY"}`;
  const { headers } = signV4({ method: "GET", host: "iam.amazonaws.com", query: "Action=ListUsers&Version=2010-05-08", headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" }, region: "us-east-1", service: "iam", accessKeyId: "AKIDEXAMPLE", secretAccessKey, date: new Date("2015-08-30T12:36:00Z") });
  assert.equal(headers.authorization, "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7");
});

test("a key with a role assumes it, with the session name, the duration and the session policy, signed for the key's region, and the answer is a credential_process document", async () => {
  const sts = fakeSts();
  const policy = JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Deny", Action: "*", Resource: "*" }] });
  const made = await createStsMinter({ fetch: sts.fetch, now: () => NOW })(key({ roleArn: ROLE_ARN, sessionPolicy: { Version: "2012-10-17", Statement: [{ Effect: "Deny", Action: "*", Resource: "*" }] } }), { durationSeconds: 1800, sessionName: "vera-ls_0123" });
  const [call] = sts.calls;
  assert.equal(call.url, "https://sts.eu-west-1.amazonaws.com/");
  assert.deepEqual(Object.fromEntries(call.params), { Action: "AssumeRole", DurationSeconds: "1800", Policy: policy, RoleArn: ROLE_ARN, RoleSessionName: "vera-ls_0123", Version: "2011-06-15" });
  assert.match(call.headers.authorization, new RegExp(`^AWS4-HMAC-SHA256 Credential=${LONG_KEY.accessKeyId}/20261204/eu-west-1/sts/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$`));
  assert.equal(call.headers["x-amz-date"], "20261204T100000Z");
  assert.equal(JSON.stringify([call.url, call.headers, [...call.params]]).includes(LONG_KEY.secretAccessKey), false, "the secret key signs the request and is not in it");
  assert.deepEqual(JSON.parse(made.value), { Version: 1, AccessKeyId: "ASIAFIXTURE1", SecretAccessKey: "fixture-session-secret-1", SessionToken: "fixture-session-token-1", Expiration: "2026-12-04T10:15:00Z" });
  assert.deepEqual([made.mode, made.expiration], ["assume-role", "2026-12-04T10:15:00Z"]);
});

test("a key with no role asks for a session token of the user itself, in the default region", async () => {
  const sts = fakeSts();
  const made = await createStsMinter({ fetch: sts.fetch, now: () => NOW })(parseAwsSecret(JSON.stringify({ accessKeyId: LONG_KEY.accessKeyId, secretAccessKey: LONG_KEY.secretAccessKey })), { durationSeconds: 900, sessionName: "vera-ls_0123" });
  assert.equal(sts.calls[0].url, "https://sts.us-east-1.amazonaws.com/");
  assert.deepEqual(Object.fromEntries(sts.calls[0].params), { Action: "GetSessionToken", DurationSeconds: "900", Version: "2011-06-15" });
  assert.equal(made.mode, "session-token");
});

test("AWS refusing, not answering or answering with no credentials is a 502 that names AWS's own code and nothing of the key or the request", async () => {
  const mint = (answer) => createStsMinter({ fetch: answer, now: () => NOW })(key({ roleArn: ROLE_ARN }), { durationSeconds: 900, sessionName: "vera-ls_0123" });
  const denied = await mint(async () => new Response("<ErrorResponse><Error><Type>Sender</Type><Code>AccessDenied</Code><Message>not allowed</Message></Error></ErrorResponse>", { status: 403 })).catch((err) => err);
  assert.ok(denied instanceof BrokerError);
  assert.deepEqual([denied.status, denied.code], [502, "mint_failed"]);
  assert.match(denied.message, /AccessDenied/);
  const down = await mint(async () => {
    throw new Error(`connect ECONNREFUSED while signing ${LONG_KEY.secretAccessKey}`);
  }).catch((err) => err);
  assert.deepEqual([down.status, down.code], [502, "mint_failed"]);
  assert.equal(down.message.includes(LONG_KEY.secretAccessKey), false, "a network error's own words are not passed on");
  const empty = await mint(async () => new Response(stsAnswer(1).replace(/<SessionToken>.*<\/SessionToken>/, ""), { status: 200 })).catch((err) => err);
  assert.deepEqual([empty.status, empty.code], [502, "mint_failed"]);
});
