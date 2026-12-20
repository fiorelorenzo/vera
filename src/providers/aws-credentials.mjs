// The AWS credentials a service signs a Bedrock call with. Two sources, no SDK, and never the long key:
//
//   the provider names a credential   the short-lived credentials the secrets broker keeps for the head (`src/services/secrets-broker/bedrock-credentials.mjs`), read from its file in the broker's
//                                     state under the services' home (`dir`). Only the broker opens the `aws` secret; a service that cannot find the file, or finds it ended, says so
//   it names none                     the host's EC2 instance role, read from the instance metadata service with IMDSv2 (a token first, then the role's credentials)
//
// Both are read at the call that needs them, never at load, so a rotated key or role is the next call's. A role is kept until a minute before it ends, and a metadata service that did not answer is
// not asked again for 30 seconds (a host that is not on EC2 would otherwise spend the metadata timeouts on every call). Everything here is bound by the caller's own deadline. A failure says what could
// not be reached and never holds a key.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BEDROCK_CREDENTIALS_FILE } from "../secrets/bedrock-credentials.mjs";

export const IMDS_URL = "http://169.254.169.254";
const IMDS_TIMEOUT_MS = 2_000;
const IMDS_TOKEN_TTL_SECONDS = "21600";
/** The credentials are used only while more than this is left, so a call that starts with them does not end after them. */
const MARGIN_MS = 60_000;
/** How long a metadata service that failed is left alone. */
export const IMDS_RETRY_MS = 30_000;

/** What could not be obtained, in words for the log of the service that asked. */
export class AwsCredentialsError extends Error {
  constructor(message) {
    super(message);
    this.name = "AwsCredentialsError";
  }
}

const shared = new Map();

/**
 * @param {object} options
 * @param {string | null} options.credential - the NAME of the provider's `aws` credential, or null for the instance role.
 * @param {string} [options.dir] - the broker's directory of the head's credentials (needed with a `credential`).
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {Map<string, object>} [options.cache] - what the metadata service answered (or failed to), by address; a test gives its own.
 * @param {string} [options.imdsUrl]
 * @returns {(options?: { signal?: AbortSignal }) => Promise<{ accessKeyId: string, secretAccessKey: string, sessionToken: string, expiresAt: number }>} `signal` ends the attempt when the caller's own deadline does.
 */
export function awsCredentialSource({ credential, dir, fetchImpl, now = Date.now, cache = shared, imdsUrl = IMDS_URL }) {
  const send = (...args) => (fetchImpl ?? globalThis.fetch)(...args);

  function fromBroker() {
    let got;
    try {
      got = JSON.parse(readFileSync(join(dir, BEDROCK_CREDENTIALS_FILE), "utf8"));
    } catch (err) {
      throw new AwsCredentialsError(`the provider's credential "${credential}" is exchanged by the secrets broker, which has not made short-lived credentials where this service reads them (${err?.code ?? "unreadable"}): is the broker running?`);
    }
    const expiresAt = Date.parse(got?.Expiration);
    if (!got?.AccessKeyId || !got?.SecretAccessKey || !got?.SessionToken || !Number.isFinite(expiresAt)) throw new AwsCredentialsError("the broker's short-lived credentials are not in the shape of a credential_process answer");
    if (expiresAt - now() <= MARGIN_MS) throw new AwsCredentialsError("the broker's short-lived credentials have ended and have not been made again; its log says why");
    return { accessKeyId: got.AccessKeyId, secretAccessKey: got.SecretAccessKey, sessionToken: got.SessionToken, expiresAt };
  }

  async function imds(signal) {
    const asks = (path, init = {}) => send(`${imdsUrl}${path}`, { ...init, redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(IMDS_TIMEOUT_MS)]) : AbortSignal.timeout(IMDS_TIMEOUT_MS) });
    try {
      const token = await asks("/latest/api/token", { method: "PUT", headers: { "x-aws-ec2-metadata-token-ttl-seconds": IMDS_TOKEN_TTL_SECONDS } });
      if (!token.ok) throw new Error(`the metadata service answered ${token.status} to the token request`);
      const headers = { "x-aws-ec2-metadata-token": (await token.text()).trim() };
      const list = await asks("/latest/meta-data/iam/security-credentials/", { headers });
      if (!list.ok) throw new Error(list.status === 404 ? "this instance has no role" : `the metadata service answered ${list.status} for the role`);
      const role = (await list.text()).split(/\r?\n/)[0].trim();
      if (!/^[\w+=,.@-]{1,128}$/.test(role)) throw new Error("the metadata service named no role");
      const got = await asks(`/latest/meta-data/iam/security-credentials/${encodeURIComponent(role)}`, { headers });
      if (!got.ok) throw new Error(`the metadata service answered ${got.status} for the role's credentials`);
      const data = await got.json();
      if (!data?.AccessKeyId || !data?.SecretAccessKey || !data?.Token) throw new Error("the metadata service answered no credentials");
      return { accessKeyId: data.AccessKeyId, secretAccessKey: data.SecretAccessKey, sessionToken: data.Token, expiresAt: Date.parse(data.Expiration) };
    } catch (err) {
      throw new AwsCredentialsError(`the provider names no credential and the instance role could not be read (${err?.name === "TimeoutError" || err?.name === "AbortError" ? "the metadata service did not answer in time" : err?.message ?? err}); on a host with no instance role, give the bedrock provider a credential`);
    }
  }

  return async function get({ signal } = {}) {
    if (credential !== null && credential !== undefined) return fromBroker();
    const key = `imds:${imdsUrl}`;
    const held = cache.get(key);
    if (held?.failure && held.until > now()) throw held.failure;
    if (held?.promise) {
      const value = await held.promise.catch(() => null);
      if (value && value.expiresAt - now() > MARGIN_MS) return value;
    }
    const promise = imds(signal);
    cache.set(key, { promise });
    try {
      return await promise;
    } catch (err) {
      // A caller that gave up is not the metadata service failing: only its own failure is remembered.
      if (cache.get(key)?.promise === promise) {
        if (signal?.aborted) cache.delete(key);
        else cache.set(key, { failure: err, until: now() + IMDS_RETRY_MS });
      }
      throw err;
    }
  };
}
