// Whether the store `storage.files` names does what the head asks of it, proven with a small object of its own: written, read back, deleted, and refused to whoever
// asks with no credential (docs/develop/servers/file-storage.md, "Testing the store"). `veractl doctor` and the button of the Storage area in Settings run this one probe.
// Nothing here prints, logs or returns a key: a failure says which request was refused and which permission it needs.
import { createHmac, randomBytes } from "node:crypto";
import { s3Access, s3Bucket } from "./backup/s3.mjs";
import { resolveCredentialPath } from "../render/render-env.mjs";
import { credentialAad, readCredential } from "../secrets/vault.mjs";

const TIMEOUT_MS = 7_000;
const AZURE_VERSION = "2023-11-03";
const IMDS_URL = "http://169.254.169.254";
export const PROBE_PREFIX = "vera-probe/";
/** The order a person reads the steps in; the unsigned read is asked while the object is still there. */
export const PROBE_STEPS = Object.freeze(["write", "read", "delete", "unsigned"]);

/** What each request needs, in the words of the provider's own policy. */
export const S3_PERMISSIONS = Object.freeze({ write: "s3:PutObject", read: "s3:GetObject", delete: "s3:DeleteObject" });
export const AZURE_ROLE = "Storage Blob Data Contributor";

class ProbeFailure extends Error {
  constructor(code, detail = {}) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const SAFE_CODE = /^[A-Za-z0-9]{1,64}$/;
const DENIED = new Set(["AccessDenied", "AllAccessDisabled", "AuthorizationPermissionMismatch", "AuthorizationFailure", "InsufficientAccountPermissions"]);
const BAD_KEY = new Set(["InvalidAccessKeyId", "SignatureDoesNotMatch", "InvalidToken", "ExpiredToken", "AuthenticationFailed", "InvalidAuthenticationInfo"]);
const WRONG_REGION = new Set(["AuthorizationHeaderMalformed", "PermanentRedirect", "TemporaryRedirect", "IllegalLocationConstraintException"]);

/** The store's answer to the request of `step`, as one of the failures a person can act on. */
function refusal(step, { status, code }) {
  if (status === undefined) return new ProbeFailure("unreachable");
  if (status === 301 || status === 307 || WRONG_REGION.has(code)) return new ProbeFailure("wrong_region");
  if (code === "NoSuchBucket") return new ProbeFailure("no_bucket");
  if (BAD_KEY.has(code)) return new ProbeFailure("bad_key");
  if (status === 403 || DENIED.has(code)) return new ProbeFailure(`${step}_denied`);
  return new ProbeFailure("refused", { status, ...(SAFE_CODE.test(code ?? "") ? { answer: code } : {}) });
}

/** The fetch of a probe: short, and a redirect is an answer to read (the wrong region), never followed. */
const bounded = (fetchImpl) => (url, init) => (fetchImpl ?? globalThis.fetch)(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });

async function read(fetchImpl, url, headers) {
  let res;
  try {
    res = await bounded(fetchImpl)(url, headers ? { headers } : {});
  } catch {
    throw new ProbeFailure("unreachable");
  }
  return { res, status: res.status, text: await res.text().catch(() => "") };
}

/** The S3 side of the four requests. */
function s3Steps({ files, credentials, fetch: fetchImpl }) {
  const access = s3Access({ env: {}, tenant: { storage: { files: { ...files, credentials: undefined } } }, fetch: fetchImpl });
  const store = s3Bucket({ ...access, ...(credentials ? { credentials: async () => credentials } : {}), bucket: files.bucket, fetch: bounded(fetchImpl) });
  const ask = async (step, run) => {
    try {
      return await run();
    } catch (err) {
      if (err?.name === "AwsCredentialsError") throw new ProbeFailure("no_role");
      throw refusal(step, err ?? {});
    }
  };
  let links;
  return {
    write: (key, body) => ask("write", () => store.put(key, body)),
    async read(key) {
      links = await ask("read", () => store.links(key, 60));
      const { status, text } = await read(fetchImpl, links.signed);
      if (status !== 200) throw refusal("read", { status, code: /<Code>([^<]*)<\/Code>/.exec(text)?.[1] });
      return text;
    },
    async unsigned() {
      const { status } = await read(fetchImpl, links.unsigned);
      return status >= 200 && status < 300;
    },
    remove: (key) => ask("delete", () => store.remove(key)),
  };
}

/**
 * The fields of a connection string this product reads, or null when it names no account to reach. `http` only for a store on this machine, as for an S3 endpoint:
 * anything else would send the account's signature, or its shared access signature, in clear.
 */
export function parseConnectionString(text) {
  const fields = new Map();
  for (const part of String(text).split(";")) {
    const at = part.indexOf("=");
    if (at > 0) fields.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
  }
  const name = fields.get("accountname") ?? "";
  const endpoint = fields.get("blobendpoint") ?? (name ? `${fields.get("defaultendpointsprotocol") ?? "https"}://${name}.blob.${fields.get("endpointsuffix") ?? "core.windows.net"}` : "");
  const key = fields.get("accountkey") ?? "";
  const sas = (fields.get("sharedaccesssignature") ?? "").replace(/^\?/, "");
  if (!endpoint || (!sas && !(name && key)) || !URL.canParse(endpoint)) return null;
  const url = new URL(endpoint);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) return null;
  return { account: name, key, sas, endpoint: endpoint.replace(/\/+$/, "") };
}

/** Shared Key authorization of a Blob Storage request: the headers to send, `authorization` among them. */
export function signAzure({ method, url, account, key, headers, length }) {
  const lower = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  const ms = Object.keys(lower).filter((name) => name.startsWith("x-ms-")).sort().map((name) => `${name}:${lower[name]}\n`).join("");
  const query = [...url.searchParams.keys()].sort().map((name) => `\n${name.toLowerCase()}:${url.searchParams.getAll(name).join(",")}`).join("");
  const toSign = [method, "", "", length ? String(length) : "", "", lower["content-type"] ?? "", "", "", "", "", "", "", `${ms}/${account}${url.pathname}${query}`].join("\n");
  return { ...headers, authorization: `SharedKey ${account}:${createHmac("sha256", Buffer.from(key, "base64")).update(toSign, "utf8").digest("base64")}` };
}

/** The Azure Blob side: the head reads a blob with its own credential (no link is ever signed), so the probe does the same. */
function azureSteps({ files, connectionString, fetch: fetchImpl, now }) {
  const container = files.container ?? "files";
  let where;
  if (connectionString !== undefined) {
    where = parseConnectionString(connectionString);
    if (!where) throw new ProbeFailure("bad_connection_string");
  } else {
    where = { account: files.account, endpoint: `https://${files.account}.blob.core.windows.net` };
  }
  let token;
  const identity = async () => {
    if (token) return token;
    try {
      const res = await bounded(fetchImpl)(`${IMDS_URL}/metadata/identity/oauth2/token?api-version=2018-02-01&resource=${encodeURIComponent("https://storage.azure.com/")}`, { headers: { Metadata: "true" } });
      const answer = await res.json();
      if (!res.ok || typeof answer.access_token !== "string") throw new Error("no token");
      token = answer.access_token;
    } catch {
      throw new ProbeFailure("no_identity");
    }
    return token;
  };
  const address = (path, query = "") => new URL(`${where.endpoint}/${path}${query ? `?${query}` : ""}`);
  async function send(method, path, { query, body, headers = {} } = {}) {
    const url = address(path, query);
    let sent = { "x-ms-version": AZURE_VERSION, "x-ms-date": new Date(now()).toUTCString(), ...headers };
    if (where.key) sent = signAzure({ method, url, account: where.account, key: where.key, headers: sent, length: body?.length });
    else if (where.sas) url.search = [url.search.slice(1), where.sas].filter(Boolean).join("&");
    else sent.authorization = `Bearer ${await identity()}`;
    let res;
    try {
      res = await bounded(fetchImpl)(url.href, { method, headers: sent, ...(body ? { body } : {}) });
    } catch {
      throw new ProbeFailure("unreachable");
    }
    return { status: res.status, code: res.headers.get("x-ms-error-code") ?? undefined, text: await res.text().catch(() => "") };
  }
  const blob = (key) => `${container}/${key}`;
  return {
    async write(key, body) {
      const put = () => send("PUT", blob(key), { body, headers: { "content-type": "text/plain", "x-ms-blob-type": "BlockBlob" } });
      let res = await put();
      // The head creates a missing container, private, at its first file; so does this.
      if (res.code === "ContainerNotFound") {
        const made = await send("PUT", container, { query: "restype=container" });
        if (made.status !== 201 && made.code !== "ContainerAlreadyExists") throw refusal("write", made);
        res = await put();
      }
      if (res.status !== 201) throw refusal("write", res);
    },
    async read(key) {
      const res = await send("GET", blob(key));
      if (res.status !== 200) throw refusal("read", res);
      return res.text;
    },
    async unsigned(key) {
      const { status } = await read(fetchImpl, address(blob(key)).href, { "x-ms-version": AZURE_VERSION });
      return status >= 200 && status < 300;
    },
    async remove(key) {
      const res = await send("DELETE", blob(key));
      if (res.status !== 202) throw refusal("delete", res);
    },
  };
}

/** What a failure says to whoever reads the doctor; Settings words the same codes in the person's language. */
export function probeSentence({ kind, name, failure }) {
  const azure = kind === "azure-blob";
  const where = `${azure ? "the container" : "the bucket"} ${name}`;
  const needs = (step, verb) => (azure
    ? `the identity or connection string cannot ${verb} ${where}: give it the role ${AZURE_ROLE} on the storage account or the container`
    : `the key or role cannot ${verb} ${where}: add the permission ${S3_PERMISSIONS[step]} on arn:aws:s3:::${name}/*`);
  switch (failure.code) {
    case "write_denied": return needs("write", "write to");
    case "read_denied": return needs("read", "read from");
    case "delete_denied": return needs("delete", "delete from");
    case "public_read": return azure
      ? `${where} answers a request with no credential: set the container's access level to private`
      : `${where} answers a request with no credential: turn on Block Public Access and remove the statement of the bucket policy that lets anyone read`;
    case "no_key": return "no key is saved: type the access key id and its secret";
    case "no_connection_string": return "no connection string is saved: type it";
    case "bad_connection_string": return "the connection string names no account and key reached over https: copy it again from the storage account's access keys";
    case "no_role": return "no key is set and the machine's role could not be read: give the host an instance role with the bucket's policy, or set a key";
    case "no_identity": return `no connection string is set and the machine has no Managed Identity: give it one with the role ${AZURE_ROLE}, or set a connection string`;
    case "bad_key": return azure ? "Azure did not accept the credential: check the connection string's key" : "the store did not accept the key: check the access key id and its secret";
    case "no_bucket": return `${where} does not exist: create it, or correct its name`;
    case "wrong_region": return `${where} is in another region: correct the region`;
    case "unreachable": return `${where} does not answer: check the ${azure ? "account name" : "region and the address of the service"}, and that this machine can reach it`;
    case "wrong_content": return `what was read back from ${where} is not what was written`;
    default: return `${where} answered ${failure.status}${failure.answer ? ` ${failure.answer}` : ""}`;
  }
}

/**
 * @param {{ files: object, credentials?: { accessKeyId: string, secretAccessKey: string }, connectionString?: string, fetch?: typeof fetch, now?: () => number }} args
 *   `files` is a `storage.files` block of kind `s3` or `azure-blob`; without `credentials` / `connectionString` the machine's role or identity is used.
 * @returns {Promise<{ ok: boolean, kind: string, name: string, at: string, steps: Record<string, "ok"|"failed"|"skipped">, failure: null | { code: string, step?: string, permission?: string, status?: number, answer?: string }, reason: string | null }>}
 */
export async function probeFiles({ files, credentials, connectionString, fetch: fetchImpl, now = Date.now }) {
  const kind = files.kind;
  const name = kind === "azure-blob" ? (files.container ?? "files") : files.bucket;
  const steps = Object.fromEntries(PROBE_STEPS.map((step) => [step, "skipped"]));
  let failure = null;
  const fail = (step, err) => {
    if (!(err instanceof ProbeFailure)) throw err;
    steps[step] = "failed";
    const permission = err.code.endsWith("_denied") ? (kind === "azure-blob" ? AZURE_ROLE : S3_PERMISSIONS[step]) : undefined;
    failure ??= { code: err.code, step, ...(permission ? { permission } : {}), ...err.detail };
  };

  const token = randomBytes(12).toString("hex");
  const key = `${PROBE_PREFIX}${token}`;
  let store = null;
  let written = false;
  try {
    store = kind === "azure-blob" ? azureSteps({ files, connectionString, fetch: fetchImpl, now }) : s3Steps({ files, credentials, fetch: fetchImpl });
    await store.write(key, Buffer.from(token));
    written = true;
    steps.write = "ok";
  } catch (err) {
    fail("write", err);
  }
  if (written) {
    try {
      if ((await store.read(key)) !== token) throw new ProbeFailure("wrong_content");
      steps.read = "ok";
      if (await store.unsigned(key)) throw Object.assign(new ProbeFailure("public_read"), { at: "unsigned" });
      steps.unsigned = "ok";
    } catch (err) {
      fail(err.at ?? (steps.read === "ok" ? "unsigned" : "read"), err);
    }
    // Deleted whatever the reads said, so a failed test leaves nothing behind where it can help it.
    try {
      await store.remove(key);
      steps.delete = "ok";
    } catch (err) {
      fail("delete", err);
    }
  }
  return { ok: failure === null, kind, name, at: new Date(now()).toISOString(), steps, failure, reason: failure ? probeSentence({ kind, name, failure }) : null };
}

/** `veractl doctor`'s row for the store the tenant's files are in, with the credentials the head is rendered with. */
export async function checkFileStorage(tenant, { clientsDir, fetch: fetchImpl } = {}) {
  const row = "file-storage";
  const files = tenant.storage?.files;
  if (files === undefined || files.kind === "local") return { name: row, status: "skipped", reason: "the files are on this server" };
  const value = (ref) => readCredential(resolveCredentialPath(clientsDir, tenant, tenant.credentials[ref]), { aad: credentialAad(tenant.id, ref), tenant }).trim();
  let credentials;
  let connectionString;
  try {
    if (files.credentials) credentials = { accessKeyId: value(files.credentials.accessKeyId), secretAccessKey: value(files.credentials.secretAccessKey) };
    if (files.connectionString) connectionString = value(files.connectionString);
  } catch (err) {
    return { name: row, status: "fail", reason: `the store's credential could not be read (${err.code ?? "it does not open"})` };
  }
  const result = await probeFiles({ files, credentials, connectionString, fetch: fetchImpl });
  return result.ok
    ? { name: row, status: "pass", reason: `${result.name}: written, read, deleted, and refused without a credential` }
    : { name: row, status: "fail", reason: result.reason };
}
