import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fakeS3, KEYS } from "./s3.fixture.mjs";
import { badS3Destination, filesInBucket, parseS3Url, s3Access, s3Archive, s3Bucket, s3CopyUrl, s3Destination } from "./s3.mjs";
import { text } from "node:stream/consumers";
import { buildManifest, isCopyOf } from "./manifest.mjs";
import { checkBucket } from "./restore.mjs";

const env = { AWS_ACCESS_KEY_ID: KEYS.accessKeyId, AWS_SECRET_ACCESS_KEY: KEYS.secretAccessKey, AWS_REGION: "eu-central-1", AWS_ENDPOINT_URL_S3: "http://127.0.0.1:9000" };
const NAME = "vera-vera-20261222T030000Z.asbk";
const read = async (stream) => Buffer.concat(await stream.toArray());

test("a bucket destination is s3://bucket[/prefix] and nothing that climbs", () => {
  assert.deepEqual(parseS3Url("s3://copies/prod/"), { bucket: "copies", prefix: "prod/" });
  assert.deepEqual(parseS3Url("s3://copies"), { bucket: "copies", prefix: "" });
  for (const bad of ["s3://", "s3://C/x", "s3://copies/../x", "/mnt/copies"]) assert.ok(badS3Destination(bad), bad);
});

test("a copy goes up in parts, is listed once whole, reads back byte for byte and can be pruned", async () => {
  const store = fakeS3();
  const access = s3Access({ env, fetch: store.fetch });
  const destination = s3Destination({ url: "s3://copies/prod", access, partBytes: 64 * 1024 });
  assert.equal(await destination.probe(), null);
  const bytes = randomBytes(200 * 1024);
  const sink = destination.open(NAME);
  for (let i = 0; i < bytes.length; i += 8192) sink.stream.write(bytes.subarray(i, i + 8192));
  assert.deepEqual(await destination.list(), [], "nothing is a copy before the upload is completed");
  sink.stream.end();
  assert.deepEqual(await sink.finish(), { bytes: bytes.length });
  assert.deepEqual((await destination.list()).map((c) => [c.name, c.bytes]), [[NAME, bytes.length]]);
  assert.deepEqual(await read(await s3Archive({ url: `s3://copies/prod/${NAME}`, access })()), bytes);
  await destination.remove([NAME]);
  assert.equal(store.objects.size, 0);
});

test("a copy that is abandoned leaves no object and no upload", async () => {
  const store = fakeS3();
  const sink = s3Destination({ url: "s3://copies", access: s3Access({ env, fetch: store.fetch }), partBytes: 1024 }).open(NAME);
  sink.stream.write(randomBytes(4096));
  await new Promise((resolve) => setImmediate(resolve));
  await sink.abort();
  assert.equal(store.objects.size + store.uploads.size, 0);
});

test("a bucket that refuses or does not answer is said in words", async () => {
  const store = fakeS3();
  const refused = s3Destination({ url: "s3://other", access: s3Access({ env, fetch: store.fetch }) });
  assert.match(await refused.probe(), /the bucket other answered 404 NoSuchBucket/);
  const dead = s3Destination({ url: "s3://copies", access: s3Access({ env: { ...env, AWS_ENDPOINT_URL_S3: "http://127.0.0.1:1" } }) });
  assert.match(await dead.probe(), /does not answer/);
});

test("a part the bucket refuses fails the writer with the bucket's answer, not a bare abort", async () => {
  const store = fakeS3();
  const fetch = async (url, init) => (init?.method === "PUT" ? new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }) : store.fetch(url, init));
  const sink = s3Destination({ url: "s3://copies", access: s3Access({ env, fetch }), partBytes: 1024 }).open(NAME);
  const failed = new Promise((resolve) => sink.stream.on("error", resolve));
  sink.stream.write(randomBytes(4096));
  assert.match((await failed).message, /answered 403 AccessDenied/);
  await assert.rejects(sink.finish(), /answered 403 AccessDenied/);
  await sink.abort();
  assert.equal(store.uploads.size, 0);
});

test("the files' bucket is checked at the store the copy names, whatever the environment says for reading the copy", async () => {
  const asked = [];
  const store = fakeS3({ bucket: "files" });
  const fetch = async (url, init) => {
    asked.push(new URL(url).host);
    return store.fetch(url, init);
  };
  await checkBucket({ kind: "s3", bucket: "files", region: "eu-central-1", endpoint: "http://files.internal:9000" }, { env: { ...env, AWS_REGION: "us-east-1" }, fetch });
  assert.deepEqual(asked, ["files.internal:9000"]);
});

test("a copy belongs to one tenant, also when another's id starts with its own", () => {
  assert.ok(isCopyOf(NAME, "vera"));
  for (const [name, id] of [["vera-acme-eu-20261222T030000Z.asbk", "acme"], ["vera-zeta-20261222T030000Z.asbk", "acme"]]) assert.ok(!isCopyOf(name, id), name);
});

test("files in a bucket are recorded in the manifest, without any key", () => {
  const storage = filesInBucket({ storage: { files: { kind: "s3", bucket: "files", region: "eu-central-1", credentials: { accessKeyId: "A", secretAccessKey: "B" } } } });
  assert.deepEqual(storage, { kind: "s3", bucket: "files", region: "eu-central-1" });
  assert.deepEqual(buildManifest({ tenantId: "vera", storage, entries: [{ kind: "mongo", key: "mongo" }] }).storage, storage);
  assert.equal(filesInBucket({ storage: { files: { kind: "local" } } }), null);
});

test("a destination that names its region is signed for it, whatever the environment and the files say, and its copy's address keeps it", async () => {
  const fake = fakeS3({ region: "eu-south-1" });
  const access = s3Access({ env: { AWS_ACCESS_KEY_ID: KEYS.accessKeyId, AWS_SECRET_ACCESS_KEY: KEYS.secretAccessKey, AWS_ENDPOINT_URL_S3: "https://minio.example.test" }, fetch: fake.fetch });
  const url = "s3://copies/prod?region=eu-south-1";
  assert.equal(await s3Destination({ url, access }).probe(), null);
  assert.match(await s3Destination({ url: "s3://copies/prod", access }).probe(), /SignatureDoesNotMatch/, "with no region named this one is signed for us-east-1");
  assert.equal(s3CopyUrl(url, "a.asbk"), "s3://copies/prod/a.asbk?region=eu-south-1");
  fake.objects.set("prod/a.asbk", Buffer.from("copy"));
  assert.equal(await text(await s3Archive({ url: s3CopyUrl(url, "a.asbk"), access })()), "copy");
  assert.equal(parseS3Url("s3://copies/prod?region=eu&x=1"), null);
});

test("a bucket with Object Lock takes a copy: each part carries its checksum", async () => {
  const fake = fakeS3({ objectLock: true });
  const store = s3Bucket({ bucket: "copies", region: "eu-central-1", endpoint: "https://minio.example.test", credentials: async () => KEYS, fetch: fake.fetch });
  const upload = store.upload("a", { partBytes: 8 });
  upload.stream.end(Buffer.from("twenty bytes of copy"));
  await upload.finish();
  assert.equal(fake.objects.get("a").toString(), "twenty bytes of copy");
});
