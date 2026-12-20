import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBedrockRefresher, SESSION_NAME } from "./bedrock-credentials.mjs";
import { createStsMinter, signV4 } from "./sts.mjs";
import { BEDROCK_MOUNT, BEDROCK_PROFILE, bedrockConfigText } from "../../secrets/bedrock-credentials.mjs";

// Every key here is invented at run time: nothing in this file is, or looks like, a real AWS credential, and no call leaves the process.
const invented = () => ({ accessKeyId: `AKIA${randomBytes(8).toString("hex").toUpperCase()}`, secretAccessKey: randomBytes(30).toString("base64") });

/** A tenant file holding a bedrock provider that names the credential `BEDROCK_AWS` (or none). */
const tenantWith = (credential) => ({ tenant: { id: "t", models: { providers: [{ id: "bedrock", kind: "bedrock", region: "eu-west-1", ...(credential ? { credential } : {}) }] } } });
const secretText = (key, extra = "") => `accessKeyId=${key.accessKeyId}\nsecretAccessKey=${key.secretAccessKey}\nregion=eu-west-1\n${extra}`;

/**
 * A stand-in for STS that does what AWS does to a request: it recomputes the Signature Version 4 signature from what it received and the secret key it knows for that access key id, and refuses the call
 * when the two differ. It answers with the XML of `GetSessionToken`/`AssumeRole`, whose credentials are the numbered ones below, ending `lifetime` seconds after the request's own `x-amz-date`.
 */
function stubSts(keys, { lifetime = 900 } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const host = new URL(url).host;
    const headers = Object.fromEntries(Object.entries(init.headers).map(([name, value]) => [name.toLowerCase(), value]));
    const credential = /Credential=([A-Z0-9]+)\/(\d{8})\/([a-z0-9-]+)\/([a-z]+)\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(headers.authorization ?? "");
    const call = { url: String(url), host, method: init.method, body: init.body, signed: credential?.[5], headers };
    calls.push(call);
    const secretAccessKey = credential && keys.get(credential[1]);
    if (!credential || !secretAccessKey) return new Response("<ErrorResponse><Error><Code>InvalidClientTokenId</Code></Error></ErrorResponse>", { status: 403 });
    const date = new Date(headers["x-amz-date"].replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
    const again = signV4({ method: init.method, host, headers: { "content-type": headers["content-type"] }, body: init.body, region: credential[3], service: credential[4], accessKeyId: credential[1], secretAccessKey, date });
    if (again.headers.authorization !== headers.authorization) return new Response("<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code></Error></ErrorResponse>", { status: 403 });
    const serial = calls.length;
    const expiration = new Date(date.getTime() + lifetime * 1000).toISOString();
    return new Response(`<GetSessionTokenResponse><GetSessionTokenResult><Credentials><AccessKeyId>ASIASTUB${serial}</AccessKeyId><SecretAccessKey>stub-secret-${serial}</SecretAccessKey><SessionToken>stub-token-${serial}</SessionToken><Expiration>${expiration}</Expiration></Credentials></GetSessionTokenResult></GetSessionTokenResponse>`, { status: 200 });
  };
  return { fetch, calls };
}

function setup({ lifetime = 900, secret = invented() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bedrock-refresh-"));
  const keys = new Map([[secret.accessKeyId, secret.secretAccessKey]]);
  const sts = stubSts(keys, { lifetime });
  let clock = Date.parse("2026-12-20T10:00:00Z");
  const state = { tenant: tenantWith("BEDROCK_AWS"), value: secretText(secret) };
  const events = [];
  const refresher = createBedrockRefresher({ current: async () => state.tenant, read: () => state.value, mint: createStsMinter({ fetch: sts.fetch, now: () => clock }), dir, now: () => clock, log: (event) => events.push(event) });
  return { dir, sts, state, events, secret, keys, refresher, advance: (seconds) => { clock += seconds * 1000; }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const credentialsIn = (dir) => JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8"));

test("the first pass exchanges the key with a correctly signed STS call and leaves the head a profile and short-lived credentials only", async () => {
  const t = setup();
  try {
    assert.equal((await t.refresher.tick()).did, "made");
    assert.equal(t.sts.calls.length, 1);
    const [call] = t.sts.calls;
    // The request is what STS expects: a POST to the regional endpoint, form-encoded, signed (Signature Version 4, scope `sts`) over host, date and content type.
    assert.equal(call.host, "sts.eu-west-1.amazonaws.com");
    assert.equal(call.method, "POST");
    assert.equal(call.signed, "content-type;host;x-amz-date");
    assert.match(call.headers.authorization, new RegExp(`^AWS4-HMAC-SHA256 Credential=${t.secret.accessKeyId}/20261220/eu-west-1/sts/aws4_request,`));
    assert.match(call.body, /^Action=GetSessionToken&DurationSeconds=900&Version=2011-06-15$/);
    // What lands in the directory: the config the head reads and the process-credentials JSON, 0600, and nothing from the long key.
    const credentials = credentialsIn(t.dir);
    assert.deepEqual(Object.keys(credentials).sort(), ["AccessKeyId", "Expiration", "SecretAccessKey", "SessionToken", "Version"]);
    assert.equal(credentials.Version, 1);
    assert.equal(credentials.AccessKeyId, "ASIASTUB1");
    assert.equal(credentials.Expiration, "2026-12-20T10:15:00.000Z");
    assert.equal(readFileSync(join(t.dir, "config"), "utf8"), bedrockConfigText());
    assert.match(bedrockConfigText(), new RegExp(`^\\[profile ${BEDROCK_PROFILE}\\]\\ncredential_process = cat ${BEDROCK_MOUNT}/credentials\\.json\\n$`));
    for (const name of ["config", "credentials.json"]) assert.equal(statSync(join(t.dir, name)).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(t.dir).sort(), ["config", "credentials.json"], "no temporary file is left behind");
    const everything = JSON.stringify(t.events) + readFileSync(join(t.dir, "config"), "utf8") + readFileSync(join(t.dir, "credentials.json"), "utf8");
    assert.ok(!everything.includes(t.secret.secretAccessKey) && !everything.includes(t.secret.accessKeyId), "the long key is in no file and no log line");
  } finally {
    t.cleanup();
  }
});

test("a role makes an AssumeRole call named for the head, narrowed by the session policy", async () => {
  const t = setup();
  try {
    t.state.value = secretText(t.secret, "roleArn=arn:aws:iam::123456789012:role/vera-bedrock\ndurationSeconds=3600\nsessionPolicy={\"Version\":\"2012-10-17\",\"Statement\":[]}\n");
    // The stub answers the same shape for both actions; what matters here is what is asked.
    await t.refresher.tick();
    const params = new URLSearchParams(t.sts.calls[0].body);
    assert.equal(params.get("Action"), "AssumeRole");
    assert.equal(params.get("RoleArn"), "arn:aws:iam::123456789012:role/vera-bedrock");
    assert.equal(params.get("RoleSessionName"), SESSION_NAME);
    assert.equal(params.get("DurationSeconds"), "3600");
    assert.equal(params.get("Policy"), '{"Version":"2012-10-17","Statement":[]}');
  } finally {
    t.cleanup();
  }
});

test("the credentials are made again before the head's SDK would ask (a third of their length gone), and not before", async () => {
  const t = setup({ lifetime: 900 });
  try {
    await t.refresher.tick();
    t.advance(60);
    assert.equal((await t.refresher.tick()).did, "kept");
    t.advance(239);
    assert.equal((await t.refresher.tick()).did, "kept", "299 s in: still the first credentials");
    assert.equal(t.sts.calls.length, 1);
    t.advance(2);
    assert.equal((await t.refresher.tick()).did, "made", "301 s in: more than five minutes remain, and a new set is made");
    assert.equal(credentialsIn(t.dir).AccessKeyId, "ASIASTUB2");
    assert.equal(t.sts.calls.length, 2);
  } finally {
    t.cleanup();
  }
});

test("a key that was replaced is exchanged at once, and a credential taken from the provider takes the file away", async () => {
  const t = setup();
  try {
    await t.refresher.tick();
    const next = invented();
    t.keys.set(next.accessKeyId, next.secretAccessKey);
    t.state.value = secretText(next);
    assert.equal((await t.refresher.tick()).did, "made");
    assert.match(t.sts.calls[1].headers.authorization, new RegExp(`Credential=${next.accessKeyId}/`));
    t.state.tenant = tenantWith(null);
    assert.equal((await t.refresher.tick()).did, "none");
    assert.deepEqual(readdirSync(t.dir), ["config"], "the head's next call has no credentials to use");
  } finally {
    t.cleanup();
  }
});

test("a refused exchange keeps the credentials the head has, is said once, and is said again to be over when it is", async () => {
  const t = setup();
  try {
    await t.refresher.tick();
    const before = readFileSync(join(t.dir, "credentials.json"), "utf8");
    t.keys.clear(); // AWS now refuses the key
    t.advance(400);
    assert.equal((await t.refresher.tick()).did, "failed");
    assert.equal((await t.refresher.tick()).did, "failed");
    assert.equal(readFileSync(join(t.dir, "credentials.json"), "utf8"), before);
    const warnings = t.events.filter((event) => event.level === "warn");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].error, /InvalidClientTokenId/);
    assert.ok(!JSON.stringify(t.events).includes(t.secret.secretAccessKey), "the log names AWS's own error code and never the key");
    t.keys.set(t.secret.accessKeyId, t.secret.secretAccessKey);
    assert.equal((await t.refresher.tick()).did, "made");
    assert.ok(t.events.some((event) => /made again/.test(event.msg)));
  } finally {
    t.cleanup();
  }
});

test("a value that is not an aws secret, or no value, makes nothing and says which field is wrong without the value", async () => {
  const t = setup();
  try {
    t.state.value = "not-an-aws-value-but-a-long-line-that-is-a-secret";
    assert.equal((await t.refresher.tick()).did, "failed");
    assert.equal(t.sts.calls.length, 0, "AWS is not asked");
    assert.deepEqual(readdirSync(t.dir), []);
    assert.ok(!JSON.stringify(t.events).includes("a-long-line-that-is-a-secret"));
    t.state.value = null;
    assert.equal((await t.refresher.tick()).did, "failed");
  } finally {
    t.cleanup();
  }
});

test("a tenant file that does not load leaves what the head has until its own clock ends it", async () => {
  const t = setup();
  try {
    await t.refresher.tick();
    t.state.tenant = { tenant: null };
    assert.equal((await t.refresher.tick()).did, "kept");
    assert.ok(readdirSync(t.dir).includes("credentials.json"));
  } finally {
    t.cleanup();
  }
});
