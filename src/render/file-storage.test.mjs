import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { parseTenantText } from "../tenant/tenant.mjs";
import { fileStorageOf, fileStrategyConfig } from "../tenant/file-storage.mjs";
import { renderEnv, renderSecrets } from "./render-env.mjs";
import { renderLibrechat } from "./render-librechat.mjs";

process.env.VERA_CONFIG_HOME = mkdtempSync(join(tmpdir(), "file-storage-config-home-"));

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "..", "tenant");
const read = (name) => parse(readFileSync(join(FIXTURES, name), "utf8"));
const load = (doc) => parseTenantText(stringify(doc), "test");
const KEY = { accessKeyId: "FILES_S3_ACCESS_KEY_ID", secretAccessKey: "FILES_S3_SECRET_ACCESS_KEY" };

/** The homebase fixture with its bucket's own key named, as an installation that has no instance role would. */
function withKey(files = {}) {
  const doc = read("tenant.homebase.fixture.yaml");
  doc.storage = { files: { kind: "s3", bucket: "homebase-vera-files", region: "eu-west-1", ...files, credentials: { ...KEY } } };
  doc.credentials = { ...doc.credentials, FILES_S3_ACCESS_KEY_ID: "files-key-id.secret", FILES_S3_SECRET_ACCESS_KEY: "files-secret.secret" };
  return doc;
}

const messageOf = (doc) => {
  try {
    load(doc);
  } catch (error) {
    return error.message;
  }
  return "";
};

test("a tenant with no storage block keeps its files on the host and renders nothing about it", () => {
  const doc = read("tenant.homebase.fixture.yaml");
  delete doc.storage;
  const tenant = load(doc);
  assert.equal(fileStorageOf(tenant), null);
  assert.deepEqual(fileStrategyConfig(tenant), {});
  assert.doesNotMatch(renderLibrechat(tenant), /fileStrateg/);
  assert.doesNotMatch(renderEnv(tenant), /^(AWS_|S3_)\w+=/m);
  doc.storage = { files: { kind: "local" } };
  assert.equal(fileStorageOf(load(doc)), null);
});

test("the two fixtures name a bucket: one reaches it with the instance role, one is an S3-compatible store", () => {
  const acme = load(read("tenant.acme.fixture.yaml"));
  assert.equal(acme.storage.files.credentials, undefined, "the instance role");
  assert.equal(acme.storage.files.urlExpirySeconds, 600, "ten minutes unless set");
  const homebase = load(read("tenant.homebase.fixture.yaml"));
  assert.equal(homebase.storage.files.endpoint, "https://s3.homebase.example.com");
});

test("kind s3 renders fileStrategy as well as fileStrategies, with the voice avatar left on the host", () => {
  const tenant = load(read("tenant.acme.fixture.yaml"));
  const config = parse(renderLibrechat(tenant));
  assert.equal(config.fileStrategy, "s3", "the head refreshes a person's avatar only when fileStrategy itself is s3");
  assert.deepEqual(config.fileStrategies, { default: "s3", avatar: "local" });
});

test("a kind of file can be kept on the host, and the avatar can not be sent to the bucket", () => {
  const config = parse(renderLibrechat(load(read("tenant.homebase.fixture.yaml"))));
  assert.deepEqual(config.fileStrategies, { default: "s3", avatar: "local", image: "local" });
  const doc = read("tenant.homebase.fixture.yaml");
  doc.storage.files.types = { avatar: "s3" };
  assert.match(messageOf(doc), /avatar/);
});

test("the head's environment names the bucket, the region, the link life, and the endpoint only when there is one", () => {
  const acme = renderEnv(load(read("tenant.acme.fixture.yaml")));
  assert.match(acme, /^AWS_BUCKET_NAME=acme-vera-files$/m);
  assert.match(acme, /^AWS_REGION=eu-central-1$/m);
  assert.match(acme, /^S3_URL_EXPIRY_SECONDS=600$/m);
  assert.doesNotMatch(acme, /^(S3_ENDPOINT_URL|AWS_FORCE_PATH_STYLE)=/m);
  assert.doesNotMatch(acme, /^(AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY)=/m, "no key in the plain env, with or without one");
  const homebase = renderEnv(load(read("tenant.homebase.fixture.yaml")));
  assert.match(homebase, /^S3_ENDPOINT_URL=https:\/\/s3\.homebase\.example\.com$/m);
  assert.doesNotMatch(homebase, /^AWS_ENDPOINT_URL=/m, "the SDK's own variable would redirect every AWS client of the head, Bedrock's too");
  assert.match(homebase, /^AWS_FORCE_PATH_STYLE=true$/m);
  assert.match(homebase, /^S3_URL_EXPIRY_SECONDS=900$/m);
});

test("the bucket user's key reaches secrets.env once, under the names the head's S3 client reads", () => {
  const tenant = load(withKey());
  const clients = mkdtempSync(join(tmpdir(), "file-storage-clients-"));
  const files = {
    "homebase/files-key-id.secret": "AKIAEXAMPLEFILES\n",
    "homebase/files-secret.secret": "example-bucket-secret",
    "homebase/hindsight.token": "hs",
    "homebase/dispatch.token": "d",
    "homebase/watch.token": "w",
    "homebase/linear-homebase.pat": "l1",
    "homebase/linear-studio.pat": "l2",
    "homebase/linear-acme.pat": "l3",
    "homebase/slack-acme-app.json": "s",
    "homebase/staffhub-acme.token": "t",
    "homebase/librechat-inbox.token": "i",
    "homebase/anthropic-api-key.secret": "a",
    "homebase/browser-personal.token": "bp",
    "homebase/browser-studio.token": "bs",
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(clients, rel)), { recursive: true });
    writeFileSync(join(clients, rel), content);
  }
  const outDir = mkdtempSync(join(tmpdir(), "file-storage-out-"));
  try {
    const { path, refs } = renderSecrets(tenant, { clientsDir: clients, outDir });
    const text = readFileSync(path, "utf8");
    assert.match(text, /^AWS_ACCESS_KEY_ID=AKIAEXAMPLEFILES$/m);
    assert.match(text, /^AWS_SECRET_ACCESS_KEY=example-bucket-secret$/m);
    assert.doesNotMatch(text, /^FILES_S3_/m, "not also under its own name");
    assert.ok(refs.includes("AWS_ACCESS_KEY_ID") && refs.includes("AWS_SECRET_ACCESS_KEY"));
    assert.doesNotMatch(renderEnv(tenant), /AKIAEXAMPLEFILES|example-bucket-secret/);
  } finally {
    rmSync(clients, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("a bucket needs its name and region, and kind local takes none of the bucket's fields", () => {
  const doc = read("tenant.acme.fixture.yaml");
  doc.storage = { files: { kind: "s3" } };
  const message = messageOf(doc);
  assert.match(message, /storage\.files\.bucket is required/);
  assert.match(message, /storage\.files\.region is required/);
  doc.storage = { files: { kind: "local", bucket: "acme-vera-files" } };
  assert.match(messageOf(doc), /only means something with kind: s3/);
  doc.storage = { files: { kind: "s3", bucket: "Not A Bucket", region: "eu-central-1" } };
  assert.match(messageOf(doc), /bucket name/);
  doc.storage = { files: { kind: "s3", bucket: "acme-vera-files", region: "eu-central-1", prefix: "x" } };
  assert.match(messageOf(doc), /Unrecognized key/, "no key prefix: one bucket per installation");
});

test("the endpoint is an origin, https unless the store is on this machine", () => {
  for (const endpoint of ["https://s3.example.com/files", "https://user:pw@s3.example.com", "http://s3.example.com", "s3.example.com", "https://s3.example.com/"]) {
    const doc = read("tenant.acme.fixture.yaml");
    doc.storage.files.endpoint = endpoint;
    assert.match(messageOf(doc), /not an origin/, endpoint);
  }
  for (const endpoint of ["https://s3.example.com", "https://s3.example.com:9000", "http://127.0.0.1:9000", "http://localhost:9000"]) {
    const doc = read("tenant.acme.fixture.yaml");
    doc.storage.files.endpoint = endpoint;
    assert.equal(messageOf(doc), "", endpoint);
  }
});

test("a link lives 300 seconds to 7 days, 600 unless set: it is a bearer URL", () => {
  const doc = read("tenant.acme.fixture.yaml");
  for (const bad of [0, 299, 604801, 1.5]) {
    doc.storage.files.urlExpirySeconds = bad;
    assert.notEqual(messageOf(doc), "", String(bad));
  }
  for (const ok of [300, 604800]) {
    doc.storage.files.urlExpirySeconds = ok;
    assert.equal(messageOf(doc), "", String(ok));
  }
});

test("the key is two names that exist in credentials, and a tenant with a bedrock provider keeps static AWS keys out of the head", () => {
  const dangling = withKey();
  delete dangling.credentials.FILES_S3_SECRET_ACCESS_KEY;
  assert.match(messageOf(dangling), /secretAccessKey names "FILES_S3_SECRET_ACCESS_KEY", which is not in credentials/);
  const same = withKey();
  same.storage.files.credentials.secretAccessKey = same.storage.files.credentials.accessKeyId;
  assert.match(messageOf(same), /one entry for both/);
  const half = withKey();
  delete half.storage.files.credentials.secretAccessKey;
  assert.notEqual(messageOf(half), "");
  const bedrock = read("tenant.acme.fixture.yaml");
  bedrock.storage.files.credentials = { ...KEY };
  bedrock.credentials = { ...bedrock.credentials, ...Object.fromEntries(Object.values(KEY).map((name) => [name, `${name}.secret`])) };
  assert.match(messageOf(bedrock), /bedrock provider keeps every static AWS key out of the head/);
});
