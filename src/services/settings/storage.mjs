// The Storage area of Settings (docs/develop/servers/file-storage.md, "From Settings"): where the files are kept, the test of a bucket or a container before it is
// saved, and the rules of a change to it. The installation's owner alone changes or tests it. The key goes to the vault like every credential, under the
// names of `FILES_CREDENTIAL_REFS`, and no answer of this module carries it: an access key id is shown by its first and last four characters.
// How many files the head holds comes with each request from the head (`x-vera-files`), which alone can count them; a store that has files stays.
import { parseConnectionString, probeFiles } from "../../install/files-probe.mjs";
import { FILES_CREDENTIAL_REFS, fileCredentialRefs, storageLock } from "../../tenant/file-storage.mjs";
import { ownerEmail, normalizeEmail } from "../../tenant/capabilities.mjs";
import { FilesStorageSchema } from "../../tenant/tenant.mjs";
import { ChangeError } from "./changes.mjs";
import { CAPABILITY } from "./fields.mjs";

const FIXED = Object.values(FILES_CREDENTIAL_REFS);
const S3_KEYS = ["bucket", "region", "endpoint", "forcePathStyle", "credentials"];
const AZURE_KEYS = ["account", "container", "connectionString"];
const refusedFor = (kind) => (kind === "s3" ? AZURE_KEYS : kind === "azure-blob" ? S3_KEYS : [...S3_KEYS, ...AZURE_KEYS, "types"]);
/** The file of a credential Settings names: `FILES_S3_ACCESS_KEY_ID` -> `files-s3-access-key-id`. */
const fileName = (ref) => ref.toLowerCase().replaceAll("_", "-");
const isFilesPath = (path) => Array.isArray(path) && path[0] === "storage" && path[1] === "files";

export const isOwner = (tenant, email) => ownerEmail(tenant) !== null && normalizeEmail(email) === ownerEmail(tenant);

/**
 * The operations a change to `storage.files` needs besides the ones the page staged, so that choosing another kind is one edit: what does not go with the new kind
 * is taken away, a compatible store is addressed by path, and a key typed for the first time gets its entry in `credentials`.
 * @param {object} config the tenant file as parsed, before the change. @param {object[]} ops @param {{ref: string, action: string}[]} creds
 */
export function completeStorageOps(config, ops, creds) {
  if (!Array.isArray(ops)) return ops;
  const typed = creds.filter((c) => c.action === "set" && FIXED.includes(c.ref) && !Object.hasOwn(config.credentials ?? {}, c.ref));
  const staged = ops.filter((op) => isFilesPath(op?.path));
  const entries = typed.map((c) => ({ op: "set", path: ["credentials", c.ref], value: fileName(c.ref) }));
  const given = new Set(creds.filter((c) => c.action === "set").map((c) => c.ref));
  if (staged.length === 0 && given.size === 0) return ops;
  const block = structuredClone(config.storage?.files ?? {});
  for (const { op, path, value } of staged) {
    let node = block;
    for (const key of path.slice(2, -1)) node = node[key] ??= {};
    if (path.length === 2) Object.assign(block, value);
    else if (op === "unset") delete node[path.at(-1)];
    else node[path.at(-1)] = value;
  }
  const extra = [];
  const drop = (key) => {
    if (block[key] === undefined) return;
    delete block[key];
    extra.push({ op: "unset", path: ["storage", "files", key] });
  };
  // A key typed for a store that names none is the store's key from now on.
  if (block.kind === "s3" && block.credentials === undefined && given.has(FILES_CREDENTIAL_REFS.accessKeyId) && given.has(FILES_CREDENTIAL_REFS.secretAccessKey)) {
    extra.push({ op: "set", path: ["storage", "files", "credentials"], value: { accessKeyId: FILES_CREDENTIAL_REFS.accessKeyId, secretAccessKey: FILES_CREDENTIAL_REFS.secretAccessKey } });
  }
  if (block.kind === "azure-blob" && block.connectionString === undefined && given.has(FILES_CREDENTIAL_REFS.connectionString)) {
    extra.push({ op: "set", path: ["storage", "files", "connectionString"], value: FILES_CREDENTIAL_REFS.connectionString });
  }
  for (const key of refusedFor(block.kind ?? "local")) drop(key);
  if (block.types !== undefined && Object.keys(block.types).length === 0) drop("types");
  if (block.kind === "s3" && staged.some((op) => op.path[2] === "endpoint")) {
    if (!block.endpoint) {
      drop("endpoint");
      drop("forcePathStyle");
    } else if (block.forcePathStyle === undefined) extra.push({ op: "set", path: ["storage", "files", "forcePathStyle"], value: true });
  }
  return [...entries, ...ops, ...extra];
}

/** The account and blob address the head reaches with a block of kind `azure-blob`: the connection string's, when it names one, else the account's own. */
function azurePlace(files, connectionString) {
  if (files.connectionString === undefined) return { account: files.account, endpoint: `https://${files.account}.blob.core.windows.net` };
  return connectionString ? parseConnectionString(connectionString) : null;
}

/**
 * Why a change may not point the head at another storage account while its container holds files, or null. `storageLock` compares the names of the tenant file;
 * the connection string carries an account and an address of its own, so replacing it, or going between it and Managed Identity, is compared by what it reaches.
 */
function azureMove({ before, after, creds, counts, read }) {
  const was = before.storage?.files;
  const now = after.storage?.files;
  if (was?.kind !== "azure-blob" || now?.kind !== "azure-blob") return null;
  const typed = creds.find((c) => c.action === "set" && c.ref === now.connectionString)?.value;
  if (typed === undefined && was.connectionString === now.connectionString) return null;
  if (counts && !counts.azure_blob) return null;
  const from = azurePlace(was, was.connectionString === undefined ? null : read(was.connectionString));
  const to = azurePlace(now, now.connectionString === undefined ? null : (typed ?? read(now.connectionString)));
  const same =
    from !== null && to !== null &&
    from.endpoint.toLowerCase() === to.endpoint.toLowerCase() &&
    (!from.account || !to.account || from.account === to.account);
  if (same) return null;
  if (!counts) return { code: "files_unknown", message: "The files of this installation could not be counted, so where they are kept was not changed. Try again from the page." };
  return { code: "files_in_store", message: `There are ${counts.azure_blob} files in the container ${was.container ?? "files"}: a credential for another storage account would leave them unreachable. Use a key of the same account.` };
}

/**
 * Refuses a change to where the files are kept, or to the key that reaches them, that this person or this installation may not have. A change that touches
 * neither passes. `read` gives the saved value of a credential of `before`.
 * @param {{ caller: { email: string, fileCounts?: object }, before: object, after: object, paths: (string|number)[][], creds: { ref: string, action: string, value?: string }[], read: (ref: string) => string | null }} args
 */
export function checkStorageChange({ caller, before, after, paths, creds, read }) {
  const refs = new Set([...FIXED, ...fileCredentialRefs(before), ...fileCredentialRefs(after)]);
  if (!paths.some((path) => path[0] === "storage") && !creds.some((c) => refs.has(c.ref))) return;
  const refuse = (code, message, status = 422) => {
    throw new ChangeError(message, { code, status, problems: [{ path: "storage.files", message }] });
  };
  if (!isOwner(before, caller.email)) refuse("not_owner", "Where the files are kept is changed by the installation's owner alone.", 403);
  const was = new Set(fileCredentialRefs(before));
  // A name of the operator's choosing would send another credential's value to the store's address.
  const foreign = fileCredentialRefs(after).find((ref) => !was.has(ref) && !FIXED.includes(ref));
  if (foreign) refuse("forbidden", `The store's key is named ${FIXED.join(", ")}: ${foreign} is another credential.`, 403);
  const typed = creds.find((c) => c.action === "set" && c.ref === after.storage?.files?.connectionString)?.value;
  if (typeof typed === "string" && !parseConnectionString(typed)) refuse("invalid", "The connection string names no account and key reached over https (http only for a store on this machine).");
  const lock = storageLock(before.storage?.files, after.storage?.files, caller.fileCounts) ?? azureMove({ before, after, creds, counts: caller.fileCounts, read });
  if (lock) refuse(lock.code, lock.message);
}

const masked = (value) => (value === null ? null : value.length >= 12 ? `${value.slice(0, 4)}…${value.slice(-4)}` : "…");
const text = (value) => (typeof value === "string" ? value.trim() : "");

/**
 * @param {{ current: () => Promise<{tenant: object|null}>, need: Function, credentials: ReturnType<import("./credentials.mjs").createCredentials>, audit: object, fetch?: typeof fetch }} deps
 */
export function createStorage({ current, need, credentials, audit, fetch: fetchImpl }) {
  /** The saved value behind a role of `FILES_CREDENTIAL_REFS`: the one the tenant file names, else the one of the product's own name. */
  function saved(tenant, role) {
    const files = tenant.storage?.files;
    const named = role === "connectionString" ? files?.connectionString : files?.credentials?.[role];
    const ref = named ?? FILES_CREDENTIAL_REFS[role];
    return Object.hasOwn(tenant.credentials, ref) ? credentials.readValue(tenant, ref) : null;
  }

  async function view(caller) {
    const { tenant } = await current();
    need(caller, tenant, CAPABILITY.read, "storage.read");
    const owner = isOwner(tenant, caller.email);
    return {
      ok: true,
      owner,
      files: caller.fileCounts ?? null,
      saved: {
        accessKeyId: owner ? masked(saved(tenant, "accessKeyId")) : null,
        secretAccessKey: saved(tenant, "secretAccessKey") !== null,
        connectionString: saved(tenant, "connectionString") !== null,
      },
    };
  }

  /** Tries the store the page describes, saved or not: what was typed and not yet saved is used, and kept nowhere. */
  async function test(caller, body = {}) {
    const action = "storage.test";
    const { tenant } = await current();
    need(caller, tenant, CAPABILITY.read, action);
    if (!isOwner(tenant, caller.email)) {
      audit.record({ actor: caller, action, outcome: "denied", detail: {} });
      throw new ChangeError("Where the files are kept is tested by the installation's owner alone.", { code: "not_owner", status: 403 });
    }
    const kind = text(body.kind);
    const block = { kind };
    for (const key of kind === "azure-blob" ? ["account", "container"] : ["bucket", "region", "endpoint"]) if (text(body[key])) block[key] = text(body[key]);
    if (block.endpoint) block.forcePathStyle = tenant.storage?.files?.forcePathStyle ?? true;
    const withKey = body.auth === "key" || body.auth === "connection";
    if (kind === "azure-blob" && withKey) block.connectionString = FILES_CREDENTIAL_REFS.connectionString;
    const parsed = FilesStorageSchema.safeParse(block);
    if (!parsed.success || kind === "local") {
      const problems = (parsed.error?.issues ?? []).map((issue) => ({ path: `storage.files.${issue.path.join(".")}`, message: issue.message }));
      throw new ChangeError(problems[0]?.message ?? "there is no store to test: the files are on this server", { code: "invalid", status: 422, problems });
    }
    const roles = !withKey ? [] : kind === "s3" ? ["accessKeyId", "secretAccessKey"] : ["connectionString"];
    const values = Object.fromEntries(roles.map((role) => [role, text(body[role]) || saved(tenant, role)]));
    const name = kind === "s3" ? parsed.data.bucket : (parsed.data.container ?? "files");
    let result;
    if (Object.values(values).some((value) => !value)) {
      const code = kind === "s3" ? "no_key" : "no_connection_string";
      result = { ok: false, kind, name, at: new Date().toISOString(), steps: { write: "skipped", read: "skipped", delete: "skipped", unsigned: "skipped" }, failure: { code }, reason: null };
    } else {
      result = await probeFiles({ files: parsed.data, fetch: fetchImpl, ...(roles.length === 0 ? {} : kind === "s3" ? { credentials: values } : { connectionString: values.connectionString }) });
    }
    audit.record({ actor: caller, action, target: name, outcome: result.ok ? "ok" : "failed", detail: result.failure ? { code: result.failure.code } : {} });
    return result;
  }

  return { view, test };
}
