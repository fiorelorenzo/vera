// The value of an `aws` secret: what is accepted, what it defaults to, and that a refusal names the field and never carries the key.
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_REGION, STS_MIN_SECONDS, awsSecretProblem, parseAwsSecret } from "./aws-secret.mjs";

/** Built at run time: a literal key-like string in a test is what the secrets scan reads as a leak. */
const ID = `AKIA${"Q".repeat(16)}`;
const SECRET = `${"k".repeat(20)}/${"z".repeat(19)}`;
const ROLE = "arn:aws:iam::123456789012:role/team/reader";

test("an access key alone is a GetSessionToken key: region and duration have defaults, and JSON and aws-style lines are the same value", () => {
  const plain = parseAwsSecret(JSON.stringify({ accessKeyId: ID, secretAccessKey: SECRET }));
  assert.deepEqual(plain, { accessKeyId: ID, secretAccessKey: SECRET, roleArn: null, region: DEFAULT_REGION, durationSeconds: STS_MIN_SECONDS, sessionPolicy: null });
  const lines = parseAwsSecret(`[default]\n# a comment\naws_access_key_id = ${ID}\nAWS_SECRET_ACCESS_KEY="${SECRET}"\nrole_arn=${ROLE}\nregion=eu-west-1\nduration_seconds=1800\n`);
  assert.deepEqual([lines.accessKeyId, lines.secretAccessKey, lines.roleArn, lines.region, lines.durationSeconds], [ID, SECRET, ROLE, "eu-west-1", 1800]);
});

test("a session policy is kept as compact JSON and needs a role, since GetSessionToken takes none", () => {
  const policy = { Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "s3:ListBucket", Resource: "*" }] };
  const kept = parseAwsSecret(JSON.stringify({ accessKeyId: ID, secretAccessKey: SECRET, roleArn: ROLE, sessionPolicy: policy }));
  assert.equal(kept.sessionPolicy, JSON.stringify(policy));
  assert.match(awsSecretProblem(JSON.stringify({ accessKeyId: ID, secretAccessKey: SECRET, sessionPolicy: policy })), /needs a roleArn/);
  assert.match(awsSecretProblem(JSON.stringify({ accessKeyId: ID, secretAccessKey: SECRET, roleArn: ROLE, sessionPolicy: "not json" })), /sessionPolicy is a JSON policy/);
});

test("what is wrong is said by field, and the sentence never holds the key", () => {
  const base = { accessKeyId: ID, secretAccessKey: SECRET };
  const problems = [
    [{ ...base, roleArn: "arn:aws:s3:::bucket" }, /roleArn/],
    [{ ...base, region: "nowhere" }, /region/],
    [{ ...base, durationSeconds: 60 }, /durationSeconds/],
    [{ ...base, durationSeconds: 7200 }, /durationSeconds/],
    [{ ...base, sessionToken: "x" }, /not one of an aws value/],
    [{ accessKeyId: ID }, /secretAccessKey/],
    [{ secretAccessKey: SECRET }, /accessKeyId/],
  ];
  for (const [value, expected] of problems) {
    const why = awsSecretProblem(JSON.stringify(value));
    assert.match(why, expected);
    assert.equal(why.includes(SECRET) || why.includes(ID), false, "no key in the sentence");
  }
  assert.match(awsSecretProblem("{ not json"), /does not parse/);
  assert.match(awsSecretProblem("just some words"), /name=value/);
  assert.equal(awsSecretProblem(JSON.stringify(base)), null);
});
