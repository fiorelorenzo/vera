// A bucket as the place a copy goes (`veractl backup --out s3://bucket/prefix`, and the same in Settings). The archive is the same encrypted stream a directory gets:
// only ciphertext leaves the machine, and the key is never put beside it. Signed with Signature Version 4 (the broker's signer), no AWS SDK.
//
// A copy goes up as a multipart upload, which the bucket shows only once it is completed, so a copy that failed halfway is never listed as one.
import { createHash } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import { awsCredentialSource } from "../../providers/aws-credentials.mjs";
import { encode, presignGet, signV4 } from "../../services/secrets-broker/sts.mjs";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { credentialAad, readCredential } from "../../secrets/vault.mjs";
import { ARCHIVE_NAME } from "./manifest.mjs";

export const PART_BYTES = 16 * 1024 * 1024;
const TIMEOUT_MS = 10 * 60_000;

export const isS3Url = (value) => typeof value === "string" && value.startsWith("s3://");

/** `s3://bucket/some/prefix?region=eu-central-1` -> `{ bucket, prefix: "some/prefix/", region }` (no `region` when none is named), or null when it is not one. */
export function parseS3Url(value) {
  const m = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?:\/([A-Za-z0-9!_.*'()/-]*))?(?:\?region=([a-z0-9-]+))?$/.exec(value ?? "");
  if (!m) return null;
  const parts = (m[2] ?? "").split("/").filter(Boolean);
  if (parts.includes("..") || parts.includes(".")) return null;
  return { bucket: m[1], prefix: parts.length ? `${parts.join("/")}/` : "", ...(m[3] ? { region: m[3] } : {}) };
}

/** The address of the object `name` under the destination `url`: the region stays at the end, where `restore` reads it. */
export function s3CopyUrl(url, name) {
  const [path, query] = url.split("?");
  return `${path.replace(/\/+$/, "")}/${name}${query ? `?${query}` : ""}`;
}

/** Why `value` is not a bucket a copy may go to, or null. */
export const badS3Destination = (value) => (parseS3Url(value) ? null : "a bucket destination is s3://<bucket>, with an optional /<prefix> and ?region=<region>");

/** Where the files of this tenant are kept when they are in a bucket (`storage.files.kind: s3`), else null: what a copy records it does not hold. */
export function filesInBucket(tenant) {
  const files = tenant?.storage?.files;
  if (files?.kind === "azure-blob") return { kind: "azure-blob", container: files.container ?? "files", ...(files.account ? { account: files.account } : {}) };
  if (files?.kind !== "s3") return null;
  return { kind: "s3", bucket: files.bucket, region: files.region, ...(files.endpoint ? { endpoint: files.endpoint } : {}), ...(files.forcePathStyle === true ? { forcePathStyle: true } : {}) };
}

/**
 * How to reach a store: its region and address (the environment's, else the tenant's `storage.files`; a region the destination itself names wins over both), and the credentials, asked at each request: `AWS_ACCESS_KEY_ID` and
 * `AWS_SECRET_ACCESS_KEY` of the environment, else the keys the tenant's `storage.files.credentials` name, else the host's instance role.
 * @param {{ env?: NodeJS.ProcessEnv, tenant?: object, clientsDir?: string, fetch?: typeof fetch }} args
 */
export function s3Access({ env = process.env, tenant, clientsDir, fetch: fetchImpl } = {}) {
  const files = tenant?.storage?.files?.kind === "s3" ? tenant.storage.files : {};
  const endpoint = env.AWS_ENDPOINT_URL_S3 || files.endpoint;
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || files.region || "us-east-1";
  const role = awsCredentialSource({ credential: null, ...(fetchImpl ? { fetchImpl } : {}) });
  const credentials = async () => {
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN };
    if (files.credentials) {
      const read = (ref) => readCredential(resolveCredentialPath(clientsDir, tenant, tenant.credentials[ref]), { aad: credentialAad(tenant.id, ref), tenant }).trim();
      return { accessKeyId: read(files.credentials.accessKeyId), secretAccessKey: read(files.credentials.secretAccessKey) };
    }
    return role();
  };
  return { region, endpoint, forcePathStyle: env.AWS_ENDPOINT_URL_S3 ? true : files.forcePathStyle, credentials, fetch: fetchImpl };
}

const xmlText = (text) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const tagsOf = (xml, name) => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]);
const tagOf = (xml, name) => tagsOf(xml, name)[0];

/** `status` and `code` are the bucket's own answer, absent when it did not answer. */
export class S3Error extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The requests a copy needs, to one bucket. @param {{ bucket: string, region: string, endpoint?: string, forcePathStyle?: boolean, credentials: () => Promise<object>, fetch?: typeof fetch }} where */
export function s3Bucket({ bucket, region, endpoint, forcePathStyle, credentials, fetch: fetchImpl = (...args) => globalThis.fetch(...args), now = Date.now }) {
  const base = new URL(endpoint ?? `https://s3.${region}.amazonaws.com`);
  const pathStyle = forcePathStyle === true || Boolean(endpoint) || bucket.includes(".");
  const host = pathStyle ? base.host : `${bucket}.${base.host}`;

  const pathOf = (key) => `/${[...(pathStyle ? [bucket] : []), ...key.split("/")].map(encode).join("/")}`;

  async function request(method, key, { query = {}, body, what, ok = [200] } = {}) {
    const path = pathOf(key);
    const search = Object.keys(query).sort().map((k) => `${encode(k)}=${encode(String(query[k]))}`).join("&");
    const payload = body ?? "";
    // A bucket with Object Lock refuses an object, and each part of one, that comes with no checksum of its own.
    const md5 = method === "PUT" ? { "content-md5": createHash("md5").update(payload).digest("base64") } : {};
    const { headers } = signV4({ method, host, path, query: search, headers: { "x-amz-content-sha256": createHash("sha256").update(payload).digest("hex"), ...md5 }, body: payload, region, service: "s3", ...(await credentials()), date: new Date(now()) });
    delete headers.host; // fetch sets it from the address, and refuses to be given it
    let res;
    try {
      res = await fetchImpl(`${base.protocol}//${host}${path}${search ? `?${search}` : ""}`, { method, headers, ...(body === undefined ? {} : { body }), redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      throw new S3Error(`${what}: ${base.protocol}//${host} does not answer (${err?.cause?.code ?? err?.name ?? err?.message})`);
    }
    if (!ok.includes(res.status)) {
      const answer = await res.text().catch(() => "");
      const code = tagOf(answer, "Code");
      throw new S3Error(`${what}: the bucket ${bucket} answered ${res.status} ${code ?? ""}`.trim(), { status: res.status, code });
    }
    return res;
  }

  /** Every object under `prefix`: `{ key, bytes, modifiedAt }`. */
  async function list(prefix, { max } = {}) {
    const found = [];
    let token;
    do {
      const xml = await (await request("GET", "", { query: { "list-type": 2, prefix, ...(max ? { "max-keys": max } : {}), ...(token ? { "continuation-token": token } : {}) }, what: `listing s3://${bucket}/${prefix}` })).text();
      for (const item of tagsOf(xml, "Contents")) found.push({ key: xmlText(tagOf(item, "Key")), bytes: Number(tagOf(item, "Size")), modifiedAt: tagOf(item, "LastModified") });
      token = !max && tagOf(xml, "IsTruncated") === "true" ? xmlText(tagOf(xml, "NextContinuationToken")) : undefined;
    } while (token);
    return found;
  }

  return {
    bucket,
    list,
    /** A small object in one request. */
    async put(key, body) {
      await request("PUT", key, { body, what: `writing s3://${bucket}/${key}` });
    },
    /** A link that reads `key` with no other credential for `seconds`, and the address of the object with none. */
    async links(key, seconds) {
      const url = new URL(`${base.protocol}//${host}${pathOf(key)}`);
      return { signed: presignGet({ url, region, ...(await credentials()), expiresSeconds: seconds, date: new Date(now()) }), unsigned: url.href };
    },
    async get(key) {
      const res = await request("GET", key, { what: `reading s3://${bucket}/${key}` });
      return Readable.fromWeb(res.body);
    },
    async remove(key) {
      await request("DELETE", key, { what: `removing s3://${bucket}/${key}`, ok: [200, 204] });
    },
    /**
     * A writable for the object `key`: `finish()` once every byte is in, `abort()` to leave nothing.
     * @param {string} key
     */
    upload(key, { partBytes = PART_BYTES } = {}) {
      const stream = new PassThrough({ highWaterMark: partBytes });
      let uploadId;
      let bytes = 0;
      const parts = [];
      const part = async (body) => {
        uploadId ??= xmlText(tagOf(await (await request("POST", key, { query: { uploads: "" }, what: `starting s3://${bucket}/${key}` })).text(), "UploadId"));
        const res = await request("PUT", key, { query: { partNumber: parts.length + 1, uploadId }, body, what: `writing s3://${bucket}/${key}` });
        parts.push(res.headers.get("etag"));
      };
      const done = (async () => {
        let held = [];
        let size = 0;
        for await (const chunk of stream) {
          held.push(chunk);
          size += chunk.length;
          bytes += chunk.length;
          if (size >= partBytes) {
            // Destroyed with the bucket's answer before the loop is left, which would otherwise destroy it with a bare `AbortError` for the writer to see.
            await part(Buffer.concat(held)).catch((err) => {
              stream.destroy(err);
              throw err;
            });
            held = [];
            size = 0;
          }
        }
        if (size > 0 || parts.length === 0) await part(Buffer.concat(held));
      })();
      done.catch((err) => stream.destroy(err));
      return {
        stream,
        async finish() {
          await done;
          const xml = `<CompleteMultipartUpload>${parts.map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${etag}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
          const answer = await (await request("POST", key, { query: { uploadId }, body: xml, what: `finishing s3://${bucket}/${key}` })).text();
          // S3 may answer 200 and put the failure in the body.
          if (/<Error>/.test(answer)) throw new S3Error(`finishing s3://${bucket}/${key}: ${tagOf(answer, "Code")}`);
          return { bytes };
        },
        async abort() {
          stream.destroy();
          await done.catch(() => {});
          if (uploadId) await request("DELETE", key, { query: { uploadId }, what: `abandoning s3://${bucket}/${key}`, ok: [200, 204] }).catch(() => {});
        },
      };
    },
  };
}

/**
 * A bucket destination in the shape `backupDirectory` answers for a directory (`probe`, `open`, `list`, `remove`).
 * @param {{ url: string, access: ReturnType<typeof s3Access>, partBytes?: number }} args
 */
export function s3Destination({ url, access, partBytes }) {
  const at = parseS3Url(url);
  if (!at) throw new S3Error(badS3Destination(url));
  const store = s3Bucket({ ...access, bucket: at.bucket, ...(at.region ? { region: at.region } : {}) });
  return {
    mode: "s3",
    async probe() {
      try {
        await store.list(at.prefix, { max: 1 });
        return null;
      } catch (err) {
        return err.message;
      }
    },
    open(name) {
      if (!ARCHIVE_NAME.test(name)) throw new Error(`${name} is not a name this product gives a copy`);
      return store.upload(`${at.prefix}${name}`, partBytes ? { partBytes } : {});
    },
    async list() {
      return (await store.list(at.prefix))
        .map((o) => ({ name: o.key.slice(at.prefix.length), bytes: o.bytes, modifiedAt: o.modifiedAt }))
        .filter((c) => ARCHIVE_NAME.test(c.name))
        .sort((a, b) => (a.name < b.name ? 1 : -1));
    },
    async remove(names) {
      for (const name of names.filter((n) => ARCHIVE_NAME.test(n))) await store.remove(`${at.prefix}${name}`);
    },
  };
}

/** The copy `s3://bucket/prefix/name`, as a stream, each time it is called. */
export function s3Archive({ url, access }) {
  const at = parseS3Url(url);
  const key = at?.prefix.replace(/\/$/, "");
  if (!key) throw new S3Error(`${url} names no copy: s3://<bucket>[/<prefix>]/<file>`);
  return () => s3Bucket({ ...access, bucket: at.bucket, ...(at.region ? { region: at.region } : {}) }).get(key);
}
