// The AWS credentials a service signs a Bedrock call with. Two sources, no SDK:
//
//   the provider names a credential   an `aws` secret (`src/secrets/aws-secret.mjs`) read through the caller's `readCredential` and exchanged with STS for short-lived credentials by the
//                                     same minter the broker uses (`src/services/secrets-broker/sts.mjs`, a Signature Version 4 request); the long key stays in memory for the call
//   it names none                     the host's EC2 instance role, read from the instance metadata service with IMDSv2 (a token first, then the role's credentials)
//
// Both are kept until a minute before they end (a module-level cache, so a client made for one call shares what the last one got), and read at the call that needs them, never at load, so a
// rotated key or role is the next call's. A failure says what could not be reached and never holds a key.
import { parseAwsSecret } from "../secrets/aws-secret.mjs";
import { createStsMinter } from "../services/secrets-broker/sts.mjs";

export const IMDS_URL = "http://169.254.169.254";
const IMDS_TIMEOUT_MS = 2_000;
const IMDS_TOKEN_TTL_SECONDS = "21600";
/** The credentials are made again when less than this is left, so a call that starts with them does not end after them. */
const MARGIN_MS = 60_000;
export const SESSION_NAME = "vera-service";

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
 * @param {(name: string) => string} [options.readCredential] - the value of a credential of the tenant (needed with a `credential`).
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {Map<string, Promise<object>>} [options.cache] - a test gives its own.
 * @param {string} [options.imdsUrl]
 * @returns {() => Promise<{ accessKeyId: string, secretAccessKey: string, sessionToken: string, expiresAt: number }>}
 */
export function awsCredentialSource({ credential, readCredential, fetchImpl, now = Date.now, cache = shared, imdsUrl = IMDS_URL }) {
  const send = (...args) => (fetchImpl ?? globalThis.fetch)(...args);

  async function imds() {
    const asks = (path, init = {}) => send(`${imdsUrl}${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(IMDS_TIMEOUT_MS) });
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
      throw new AwsCredentialsError(`the provider names no credential and the instance role could not be read (${err?.name === "TimeoutError" ? "the metadata service did not answer" : err?.message ?? err}); on a host with no instance role, give the bedrock provider a credential`);
    }
  }

  async function sts() {
    let secret;
    try {
      secret = parseAwsSecret(readCredential(credential));
    } catch (err) {
      throw new AwsCredentialsError(`credential "${credential}" cannot be used: ${err?.message ?? err}`);
    }
    const stamp = `sts:${secret.accessKeyId}:${secret.roleArn}:${secret.durationSeconds}:${secret.sessionPolicy}`;
    return { stamp, secret };
  }

  return async function get() {
    let key = `imds:${imdsUrl}`;
    let make = imds;
    if (credential !== null && credential !== undefined) {
      const { stamp, secret } = await sts();
      key = stamp;
      make = async () => {
        let minted;
        try {
          minted = await createStsMinter({ fetch: send, now })(secret, { durationSeconds: secret.durationSeconds, sessionName: SESSION_NAME });
        } catch (err) {
          throw new AwsCredentialsError(`AWS did not make credentials from "${credential}": ${err?.message ?? err}`);
        }
        const got = JSON.parse(minted.value);
        return { accessKeyId: got.AccessKeyId, secretAccessKey: got.SecretAccessKey, sessionToken: got.SessionToken, expiresAt: Date.parse(minted.expiration) };
      };
    }
    const held = cache.get(key);
    if (held) {
      const value = await held.catch(() => null);
      if (value && value.expiresAt - now() > MARGIN_MS) return value;
    }
    const next = make();
    cache.set(key, next);
    try {
      return await next;
    } catch (err) {
      if (cache.get(key) === next) cache.delete(key);
      throw err;
    }
  };
}
