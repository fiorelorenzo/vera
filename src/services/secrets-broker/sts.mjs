// Short-lived AWS credentials for a secret of type `aws` (`src/secrets/aws-secret.mjs`): the broker holds the long IAM key and exchanges it with STS, over a request it signs itself (Signature
// Version 4, `signV4`), for credentials that end by their own clock. The key is in this process only for the time of the call, and what comes back is the JSON an AWS client reads from a
// `credential_process` (`{ Version: 1, AccessKeyId, SecretAccessKey, SessionToken, Expiration }`), so a run that has it never held the key it was minted from.
//
//   GetSessionToken   the key has no role: credentials of the IAM user itself, for `DurationSeconds`.
//   AssumeRole        the key has a role: credentials of that role for `DurationSeconds`, named `RoleSessionName` (which CloudTrail shows) and narrowed by an inline session policy when there is one.
//
// STS issues nothing shorter than 15 minutes and cannot take a session back, so the broker's part of "ends with the lease" is the other half: once a lease has ended it mints nothing more
// (`leases.mjs`), and what was minted dies within its duration. A failure is a 502 `mint_failed` that names STS's own error code and never the request.
import { createHash, createHmac } from "node:crypto";
import { BrokerError } from "../../secrets/broker-client.mjs";

const STS_VERSION = "2011-06-15";
const FORM = "application/x-www-form-urlencoded; charset=utf-8";
const TIMEOUT_MS = 15_000;

const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
/** RFC 3986 percent-encoding, as SigV4 wants it: everything but letters, digits and `-._~`. */
export const encode = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * A request signed with Signature Version 4. `headers` are the ones to send besides `host` and `x-amz-date`, which are added and signed too.
 * @param {{ method: string, host: string, path?: string, query?: string, headers?: Record<string, string>, body?: string, region: string, service: string, accessKeyId: string, secretAccessKey: string, sessionToken?: string, date: Date }} request
 * @returns {{ headers: Record<string, string> }} every header to send, `authorization` included
 */
export function signV4({ method, host, path = "/", query = "", headers = {}, body = "", region, service, accessKeyId, secretAccessKey, sessionToken, date }) {
  const amzDate = date.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const all = { ...Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value).trim()])), host, "x-amz-date": amzDate, ...(sessionToken ? { "x-amz-security-token": sessionToken } : {}) };
  const names = Object.keys(all).sort();
  const canonical = [method, path, query, ...names.map((name) => `${name}:${all[name]}`), "", names.join(";"), sha256Hex(body)].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return { headers: { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` } };
}

/**
 * A link that reads one object with no other credential, signed in its query (Signature Version 4): what a browser is handed for a file in a bucket.
 * @param {{ url: URL, region: string, accessKeyId: string, secretAccessKey: string, sessionToken?: string, expiresSeconds: number, date: Date }} request `url` with its path already encoded and no query.
 * @returns {string}
 */
export function presignGet({ url, region, accessKeyId, secretAccessKey, sessionToken, expiresSeconds, date }) {
  const amzDate = date.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const params = { "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": `${accessKeyId}/${scope}`, "X-Amz-Date": amzDate, "X-Amz-Expires": String(expiresSeconds), "X-Amz-SignedHeaders": "host", ...(sessionToken ? { "X-Amz-Security-Token": sessionToken } : {}) };
  const query = Object.keys(params).sort().map((name) => `${encode(name)}=${encode(params[name])}`).join("&");
  const canonical = ["GET", url.pathname, query, `host:${url.host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), "s3"), "aws4_request");
  return `${url.origin}${url.pathname}?${query}&X-Amz-Signature=${createHmac("sha256", key).update(toSign).digest("hex")}`;
}

const tag = (xml, name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];

const stsHost = (region) => `sts.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`;

/**
 * @param {{ fetch?: typeof fetch, now?: () => number }} options `fetch` is the one network call this makes: a test gives its own.
 * @returns {(secret: ReturnType<typeof import("../../secrets/aws-secret.mjs").parseAwsSecret>, request: { durationSeconds: number, sessionName: string }) => Promise<{ value: string, mode: "assume-role" | "session-token", expiration: string }>}
 */
export function createStsMinter({ fetch: send = (...args) => globalThis.fetch(...args), now = Date.now } = {}) {
  return async function mint(secret, { durationSeconds, sessionName }) {
    const mode = secret.roleArn === null ? "session-token" : "assume-role";
    const params = mode === "assume-role"
      ? [["Action", "AssumeRole"], ["DurationSeconds", String(durationSeconds)], ["Policy", secret.sessionPolicy], ["RoleArn", secret.roleArn], ["RoleSessionName", sessionName], ["Version", STS_VERSION]]
      : [["Action", "GetSessionToken"], ["DurationSeconds", String(durationSeconds)], ["Version", STS_VERSION]];
    const body = params.filter(([, value]) => value !== null).map(([name, value]) => `${name}=${encode(value)}`).join("&");
    const host = stsHost(secret.region);
    const { headers } = signV4({ method: "POST", host, headers: { "content-type": FORM }, body, region: secret.region, service: "sts", accessKeyId: secret.accessKeyId, secretAccessKey: secret.secretAccessKey, date: new Date(now()) });
    let response;
    let xml;
    try {
      response = await send(`https://${host}/`, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      xml = await response.text();
    } catch {
      throw new BrokerError(502, "mint_failed", "AWS did not answer, so no credentials were made");
    }
    if (!response.ok) {
      const code = /^[A-Za-z]{1,64}$/.test(tag(xml, "Code") ?? "") ? tag(xml, "Code") : `HTTP ${response.status}`;
      throw new BrokerError(502, "mint_failed", `AWS refused to make credentials (${code}); the key, its role or its duration may be wrong`);
    }
    const [AccessKeyId, SecretAccessKey, SessionToken, Expiration] = ["AccessKeyId", "SecretAccessKey", "SessionToken", "Expiration"].map((name) => tag(xml, name));
    if (!AccessKeyId || !SecretAccessKey || !SessionToken || !Expiration) throw new BrokerError(502, "mint_failed", "AWS answered without credentials");
    return { value: JSON.stringify({ Version: 1, AccessKeyId, SecretAccessKey, SessionToken, Expiration }), mode, expiration: Expiration };
  };
}
