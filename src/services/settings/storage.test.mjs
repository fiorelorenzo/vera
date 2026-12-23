import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { ADMIN, EDITOR, makeSettings } from "./test-support.mjs";
import { createServer as createSettingsServer } from "./http.mjs";
import { signV4, presignGet } from "../secrets-broker/sts.mjs";
import { signAzure, checkFileStorage } from "../../install/files-probe.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { renderSecrets } from "../../render/render-env.mjs";

const KEY_ID = `AKIA${"EXAMPLEKEY007QF2"}`;
const SECRET = "example-secret-" + "s".repeat(24);
const AZURE_KEY = Buffer.from("example-account-key-".repeat(3)).toString("base64");

/**
 * A bucket that checks the signature of what it is sent, with the key above, and refuses what `deny` names. It keeps its objects, and every request it saw.
 * @param {{ deny?: string[], publicRead?: boolean, missing?: boolean }} [options]
 */
async function s3Double({ deny = [], publicRead = false, missing = false } = {}) {
  const objects = new Map();
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, `http://${req.headers.host}`);
      seen.push({ method: req.method, url: req.url });
      const fail = (status, code) => {
        res.writeHead(status, { "content-type": "application/xml" });
        res.end(`<Error><Code>${code}</Code></Error>`);
      };
      const signed = url.searchParams.has("X-Amz-Signature");
      const authorization = req.headers.authorization;
      if (authorization) {
        const amz = req.headers["x-amz-date"];
        const date = new Date(`${amz.slice(0, 4)}-${amz.slice(4, 6)}-${amz.slice(6, 8)}T${amz.slice(9, 11)}:${amz.slice(11, 13)}:${amz.slice(13, 15)}Z`);
        const expected = signV4({ method: req.method, host: req.headers.host, path: url.pathname, headers: { "x-amz-content-sha256": createHash("sha256").update(body).digest("hex"), ...(req.headers["content-md5"] ? { "content-md5": req.headers["content-md5"] } : {}) }, body, region: "eu-central-1", service: "s3", accessKeyId: KEY_ID, secretAccessKey: SECRET, date }).headers.authorization;
        if (authorization !== expected) return fail(403, "SignatureDoesNotMatch");
      } else if (signed) {
        const amz = url.searchParams.get("X-Amz-Date");
        const date = new Date(`${amz.slice(0, 4)}-${amz.slice(4, 6)}-${amz.slice(6, 8)}T${amz.slice(9, 11)}:${amz.slice(11, 13)}:${amz.slice(13, 15)}Z`);
        const expected = presignGet({ url: new URL(`${url.origin}${url.pathname}`), region: "eu-central-1", accessKeyId: KEY_ID, secretAccessKey: SECRET, expiresSeconds: Number(url.searchParams.get("X-Amz-Expires")), date });
        if (new URL(expected).searchParams.get("X-Amz-Signature") !== url.searchParams.get("X-Amz-Signature")) return fail(403, "SignatureDoesNotMatch");
      } else if (!publicRead) return fail(403, "AccessDenied");
      if (missing) return fail(404, "NoSuchBucket");
      const operation = { PUT: "s3:PutObject", GET: "s3:GetObject", DELETE: "s3:DeleteObject" }[req.method];
      if (authorization || signed) if (deny.includes(operation)) return fail(403, "AccessDenied");
      if (req.method === "PUT") objects.set(url.pathname, body);
      if (req.method === "DELETE") objects.delete(url.pathname);
      if (req.method === "GET" && !objects.has(url.pathname)) return fail(404, "NoSuchKey");
      res.writeHead(req.method === "DELETE" ? 204 : 200);
      res.end(req.method === "GET" ? objects.get(url.pathname) : "");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, objects, seen, close: () => server.close() };
}

/** A storage account that checks the Shared Key signature, as Azurite does, and lets `role` requests through only when they are not denied. */
async function azureDouble({ deny = [], publicRead = false } = {}) {
  const account = "devstoreaccount1";
  const containers = new Set();
  const blobs = new Map();
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, `http://${req.headers.host}`);
      const fail = (status, code) => {
        res.writeHead(status, { "x-ms-error-code": code });
        res.end();
      };
      const [, , container, ...rest] = url.pathname.split("/");
      const blob = rest.join("/");
      if (req.headers.authorization) {
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => name.startsWith("x-ms-") || name === "content-type"));
        const expected = signAzure({ method: req.method, url, account, key: AZURE_KEY, headers, length: body.length }).authorization;
        if (req.headers.authorization !== expected) return fail(403, "AuthenticationFailed");
        if (deny.includes(req.method)) return fail(403, "AuthorizationPermissionMismatch");
      } else if (!publicRead) return fail(404, "ResourceNotFound");
      if (url.searchParams.get("restype") === "container") {
        containers.add(container);
        res.writeHead(201);
        return res.end();
      }
      if (!containers.has(container)) return fail(404, "ContainerNotFound");
      if (req.method === "PUT") blobs.set(blob, body);
      if (req.method === "DELETE") blobs.delete(blob);
      res.writeHead(req.method === "PUT" ? 201 : req.method === "DELETE" ? 202 : 200);
      res.end(req.method === "GET" ? blobs.get(blob) : "");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/${account}`;
  return { connectionString: `DefaultEndpointsProtocol=http;AccountName=${account};AccountKey=${AZURE_KEY};BlobEndpoint=${url};`, containers, blobs, close: () => server.close() };
}

// The fixture already keeps its files in a bucket; a fresh installation has no `storage` block.
const owned = (text) => text.replace("owner: sam@example.com", `owner: ${ADMIN.email}`).replace(/^storage:\n(?:  .*\n)+/m, "");
const NONE = { local: 0, s3: 0, azure_blob: 0 };
const owner = (fileCounts = NONE) => ({ ...ADMIN, fileCounts });
const draft = (store, extra = {}) => ({ kind: "s3", bucket: "acme-vera-files", region: "eu-central-1", endpoint: store.url, auth: "key", accessKeyId: KEY_ID, secretAccessKey: SECRET, ...extra });
const set = (key, value) => ({ op: "set", path: ["storage", "files", key], value });
const toBucket = (endpoint) => ({
  ops: [set("kind", "s3"), set("bucket", "acme-vera-files"), set("region", "eu-central-1"), set("endpoint", endpoint)],
  credentials: [{ ref: "FILES_S3_ACCESS_KEY_ID", action: "set", value: KEY_ID }, { ref: "FILES_S3_SECRET_ACCESS_KEY", action: "set", value: SECRET }],
});

async function setup(t) {
  const s = await makeSettings({ tenantText: owned });
  t.after(s.cleanup);
  const store = await s3Double();
  t.after(store.close);
  const tenantFile = () => parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  return { s, store, tenantFile };
}

const refusedWith = (code, match) => (err) => {
  assert.equal(err.code, code, err.message);
  if (match) assert.match(err.message, match);
  return true;
};

test("the owner takes a fresh installation to a bucket: tested unsaved, saved, rendered with the key under the head's names only, and doctor agrees", async (t) => {
  const { s, store, tenantFile } = await setup(t);
  const tried = await s.settings.storage.test(owner(), draft(store));
  assert.deepEqual(tried.steps, { write: "ok", read: "ok", delete: "ok", unsigned: "ok" }, tried.reason);
  assert.equal(store.objects.size, 0, "the test leaves nothing behind");
  assert.equal(tenantFile().storage, undefined, "a test saves nothing");

  const result = await s.settings.change(owner(), toBucket(store.url));
  assert.equal(result.restart, "render");
  assert.deepEqual(tenantFile().storage.files, { kind: "s3", bucket: "acme-vera-files", region: "eu-central-1", endpoint: store.url, forcePathStyle: true, credentials: { accessKeyId: "FILES_S3_ACCESS_KEY_ID", secretAccessKey: "FILES_S3_SECRET_ACCESS_KEY" } });
  assert.doesNotMatch(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), new RegExp(SECRET));

  const view = await s.settings.storage.view(owner());
  assert.deepEqual(view.saved, { accessKeyId: "AKIA…7QF2", secretAccessKey: true, connectionString: false });
  assert.doesNotMatch(JSON.stringify([view, tried, result]), new RegExp(`${SECRET}|${KEY_ID}`));

  // The saved key tests without being typed again.
  const again = await s.settings.storage.test(owner(), draft(store, { accessKeyId: "", secretAccessKey: "" }));
  assert.equal(again.ok, true, again.reason);

  const tenant = await loadTenant(s.dir);
  const tenantEnv = process.env.VERA_VAULT_KEY_FILE;
  process.env.VERA_VAULT_KEY_FILE = s.env.VERA_VAULT_KEY_FILE;
  t.after(() => (tenantEnv === undefined ? delete process.env.VERA_VAULT_KEY_FILE : (process.env.VERA_VAULT_KEY_FILE = tenantEnv)));
  const row = await checkFileStorage(tenant, { clientsDir: s.clients });
  assert.equal(row.status, "pass", row.reason);

  // Back to the host before any file: the key's entries stay in the file and reach no environment variable of the head.
  await s.settings.change(owner(), { ops: [set("kind", "local")] });
  assert.deepEqual(tenantFile().storage.files, { kind: "local" });
  const local = await loadTenant(s.dir);
  const only = { ...local, inbox: undefined, documents: undefined, credentials: Object.fromEntries(Object.entries(local.credentials).filter(([ref]) => ref.startsWith("FILES_"))) };
  assert.deepEqual(renderSecrets(only, { clientsDir: s.clients, outDir: join(s.scratch, "secrets") }).refs.filter((ref) => ref.startsWith("FILES_")), []);
});

test("each refusal of an S3 store names what to add, and no sentence carries a key", async (t) => {
  const { s } = await setup(t);
  const cases = [
    [{ deny: ["s3:PutObject"] }, "write_denied", /add the permission s3:PutObject on arn:aws:s3:::acme-vera-files\/\*/, { write: "failed", read: "skipped", delete: "skipped", unsigned: "skipped" }],
    [{ deny: ["s3:GetObject"] }, "read_denied", /s3:GetObject/, { write: "ok", read: "failed", delete: "ok", unsigned: "skipped" }],
    [{ deny: ["s3:DeleteObject"] }, "delete_denied", /s3:DeleteObject/, { write: "ok", read: "ok", delete: "failed", unsigned: "ok" }],
    [{ publicRead: true }, "public_read", /Block Public Access/, { write: "ok", read: "ok", delete: "ok", unsigned: "failed" }],
    [{ missing: true }, "no_bucket", /does not exist/, { write: "failed", read: "skipped", delete: "skipped", unsigned: "skipped" }],
  ];
  for (const [behaviour, code, sentence, steps] of cases) {
    const store = await s3Double(behaviour);
    t.after(store.close);
    const result = await s.settings.storage.test(owner(), draft(store));
    assert.equal(result.ok, false, code);
    assert.equal(result.failure.code, code);
    assert.match(result.reason, sentence);
    assert.deepEqual(result.steps, steps, code);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(`${SECRET}|${KEY_ID}`));
  }
  const store = await s3Double();
  t.after(store.close);
  assert.equal((await s.settings.storage.test(owner(), draft(store, { secretAccessKey: "wrong" }))).failure.code, "bad_key");
  assert.equal((await s.settings.storage.test(owner(), draft(store, { secretAccessKey: "" }))).failure.code, "no_key");
  const gone = await s3Double();
  gone.close();
  assert.equal((await s.settings.storage.test(owner(), draft(gone))).failure.code, "unreachable");
});

test("an installation with files on its disk is refused with the migrate command, and nothing is saved", async (t) => {
  const { s, store, tenantFile } = await setup(t);
  await assert.rejects(s.settings.change(owner({ local: 3, s3: 0, azure_blob: 0 }), toBucket(store.url)), refusedWith("files_on_host", /holds 3 files.*`veractl files migrate`/));
  assert.equal(tenantFile().storage, undefined);
  // A head that says no count is not taken for an empty installation.
  await assert.rejects(s.settings.change({ ...ADMIN }, toBucket(store.url)), refusedWith("files_unknown"));
});

test("once files are in the bucket its kind and name stay, by change and by undo, and the key is still replaced", async (t) => {
  const { s, store, tenantFile } = await setup(t);
  const first = await s.settings.change(owner(), toBucket(store.url));
  const held = owner({ local: 0, s3: 214, azure_blob: 0 });
  await assert.rejects(s.settings.change(held, { ops: [set("bucket", "other-bucket")] }), refusedWith("files_in_store", /214 files in the bucket acme-vera-files/));
  await assert.rejects(s.settings.change(held, { ops: [set("kind", "local")] }), refusedWith("files_in_store"));
  await assert.rejects(s.settings.undo(held, { commit: first.commit }), refusedWith("files_in_store"));
  assert.equal(tenantFile().storage.files.bucket, "acme-vera-files");

  const next = `AKIA${"EXAMPLEKEY00ZZZ9"}`;
  await s.settings.change(held, { credentials: [{ ref: "FILES_S3_ACCESS_KEY_ID", action: "set", value: next }] });
  assert.equal((await s.settings.storage.view(held)).saved.accessKeyId, "AKIA…ZZZ9");
  await s.settings.change(held, { ops: [set("types", { skills: "local" })] });
  assert.deepEqual(tenantFile().storage.files.types, { skills: "local" });
});

test("an administrator who is not the owner neither changes, replaces the key of, nor tests the store", async (t) => {
  const { s, store } = await setup(t);
  const can = { ...EDITOR, fileCounts: NONE };
  await assert.rejects(s.settings.change(can, { ops: [set("kind", "s3"), set("bucket", "acme-vera-files"), set("region", "eu-central-1")] }), refusedWith("not_owner"));
  await assert.rejects(s.settings.storage.test(can, draft(store)), refusedWith("not_owner"));
  assert.equal(store.seen.length, 0);
});

test("the owner cannot point the store's key at another credential, whose value would go to the address given", async (t) => {
  const { s, store } = await setup(t);
  const change = toBucket(store.url);
  change.ops.push(set("credentials", { accessKeyId: "ANTHROPIC_API_KEY", secretAccessKey: "FILES_S3_SECRET_ACCESS_KEY" }));
  change.credentials = change.credentials.slice(1);
  await assert.rejects(s.settings.change(owner(), change), refusedWith("forbidden", /ANTHROPIC_API_KEY is another credential/));
});

test("Azure Blob: the container is made private on the first write, and each refusal names the role", async (t) => {
  const { s } = await setup(t);
  const body = (double, extra = {}) => ({ kind: "azure-blob", container: "files", account: "devstoreaccount1", auth: "connection", connectionString: double.connectionString, ...extra });

  const ready = await azureDouble();
  t.after(ready.close);
  const result = await s.settings.storage.test(owner(), body(ready));
  assert.deepEqual(result.steps, { write: "ok", read: "ok", delete: "ok", unsigned: "ok" }, result.reason);
  assert.deepEqual([...ready.containers], ["files"]);
  assert.equal(ready.blobs.size, 0);

  for (const [behaviour, code, sentence] of [
    [{ deny: ["PUT"] }, "write_denied", /Storage Blob Data Contributor/],
    [{ deny: ["GET"] }, "read_denied", /cannot read from the container files.*Storage Blob Data Contributor/],
    [{ deny: ["DELETE"] }, "delete_denied", /cannot delete from/],
    [{ publicRead: true }, "public_read", /access level to private/],
  ]) {
    const double = await azureDouble(behaviour);
    t.after(double.close);
    const refused = await s.settings.storage.test(owner(), body(double));
    assert.equal(refused.failure.code, code, refused.reason);
    assert.match(refused.reason, sentence);
    assert.doesNotMatch(JSON.stringify(refused), new RegExp(AZURE_KEY.slice(0, 20)));
  }
  const bad = await s.settings.storage.test(owner(), body(ready, { connectionString: "not a connection string" }));
  assert.equal(bad.failure.code, "bad_connection_string");
});

test("over HTTP the head's count of files reaches the rule, and a count it did not send is no empty installation", async (t) => {
  const { s, store } = await setup(t);
  const server = createSettingsServer({ settings: s.settings, bearer: () => "key", identify: () => ({ ok: true, caller: { ...ADMIN } }) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const call = async (path, body, counts) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1${path}`, { method: body ? "POST" : "GET", headers: { authorization: "Bearer key", "content-type": "application/json", ...(counts ? { "x-vera-files": JSON.stringify(counts) } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  assert.deepEqual((await call("/storage", null, { local: 2, s3: 0, azure_blob: 0 })).body.files, { local: 2, s3: 0, azure_blob: 0 });
  assert.equal((await call("/changes", toBucket(store.url))).body.code, "files_unknown");
  assert.equal((await call("/changes", toBucket(store.url), { local: 2, s3: 0, azure_blob: 0 })).body.code, "files_on_host");
  assert.equal((await call("/changes", toBucket(store.url), NONE)).status, 200);
});

test("once files are in the container, a connection string for another account is refused and a new key of the same one is not", async (t) => {
  const { s, tenantFile } = await setup(t);
  const string = (account, endpoint = `https://${account}.blob.core.windows.net`) => `AccountName=${account};AccountKey=${AZURE_KEY};BlobEndpoint=${endpoint};`;
  const give = (value) => ({ credentials: [{ ref: "FILES_AZURE_CONNECTION_STRING", action: "set", value }] });
  await assert.rejects(s.settings.change(owner(), { ops: [set("kind", "azure-blob")], ...give(string("acmefiles", "http://acmefiles.example.com")) }), refusedWith("invalid", /over https/));
  await s.settings.change(owner(), { ops: [set("kind", "azure-blob")], ...give(string("acmefiles")) });
  const held = owner({ local: 0, s3: 0, azure_blob: 7 });
  await assert.rejects(s.settings.change(held, give(string("otherfiles"))), refusedWith("files_in_store", /another storage account/));
  await assert.rejects(s.settings.change(held, give(string("acmefiles", "https://elsewhere.example.com"))), refusedWith("files_in_store"));
  await assert.rejects(s.settings.change({ ...ADMIN }, give(string("otherfiles"))), refusedWith("files_unknown"));
  await assert.rejects(s.settings.change(held, { ops: [set("account", "otherfiles"), { op: "unset", path: ["storage", "files", "connectionString"] }] }), refusedWith("files_in_store"));
  await s.settings.change(held, give(string("acmefiles").replace(AZURE_KEY, Buffer.from("another-key-".repeat(4)).toString("base64"))));
  assert.equal(tenantFile().storage.files.connectionString, "FILES_AZURE_CONNECTION_STRING");
});
