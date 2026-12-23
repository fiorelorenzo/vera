// An S3 bucket as one `fetch`, for tests: path-style, the operations a copy uses, objects in memory. It recomputes the Signature Version 4 signature of what it received.
import { createHash } from "node:crypto";
import { signV4 } from "../../services/secrets-broker/sts.mjs";

export const KEYS = { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "example-secret" };

export function fakeS3({ bucket = "copies", region = "eu-central-1", objectLock = false } = {}) {
  const objects = new Map();
  const uploads = new Map();
  const fail = (status, code) => new Response(`<Error><Code>${code}</Code></Error>`, { status });
  async function fetch(url, { method = "GET", headers = {}, body } = {}) {
    const at = new URL(url);
    const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(body);
    const date = headers["x-amz-date"].replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z");
    const again = signV4({ method, host: at.host, path: at.pathname, query: at.search.slice(1), headers: { "x-amz-content-sha256": createHash("sha256").update(payload).digest("hex"), ...(headers["content-md5"] ? { "content-md5": headers["content-md5"] } : {}) }, body: payload, region, service: "s3", ...KEYS, date: new Date(date) });
    if (again.headers.authorization !== headers.authorization) return fail(403, "SignatureDoesNotMatch");
    if (headers["content-md5"] && headers["content-md5"] !== createHash("md5").update(payload).digest("base64")) return fail(400, "BadDigest");
    if (objectLock && method === "PUT" && !headers["content-md5"]) return fail(400, "InvalidRequest");
    const [, name, ...rest] = at.pathname.split("/").map(decodeURIComponent);
    if (name !== bucket) return fail(404, "NoSuchBucket");
    const key = rest.join("/");
    const q = at.searchParams;
    if (method === "GET" && q.get("list-type") === "2") {
      const items = [...objects].filter(([k]) => k.startsWith(q.get("prefix"))).map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size><LastModified>2026-12-22T00:00:00.000Z</LastModified></Contents>`);
      return new Response(`<ListBucketResult>${items.join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`);
    }
    if (method === "POST" && q.has("uploads")) {
      const id = `u${uploads.size + 1}`;
      uploads.set(id, new Map());
      return new Response(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (method === "PUT" && q.has("uploadId")) {
      uploads.get(q.get("uploadId")).set(Number(q.get("partNumber")), payload);
      return new Response("", { headers: { etag: `"part-${q.get("partNumber")}"` } });
    }
    if (method === "POST" && q.has("uploadId")) {
      const parts = uploads.get(q.get("uploadId"));
      objects.set(key, Buffer.concat([...parts.keys()].sort((a, b) => a - b).map((n) => parts.get(n))));
      uploads.delete(q.get("uploadId"));
      return new Response("<CompleteMultipartUploadResult/>");
    }
    if (method === "DELETE" && q.has("uploadId")) {
      uploads.delete(q.get("uploadId"));
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE") {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    return objects.has(key) ? new Response(objects.get(key)) : fail(404, "NoSuchKey");
  }
  return { fetch, objects, uploads };
}
