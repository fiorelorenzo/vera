// LOR-1148: the index of every secret the installation holds, and the one place that knows how to read and replace the sealed value of each. Before it, five stores
// kept secrets (credential files, machine keys' sealed files, the GitHub App's files, the hosted accounts', the proxy's) and nothing answered "who holds what", nor could
// the vault's key be changed, since no code knew every value it had sealed.
//
// What the index is. A list of RECORDS, one per secret: `id`, `type`, `class`, `owner` or `roles` (the same words as `secret-schema.mjs`, LOR-1147), the `origin` that
// found it, and its `store`: where the value lives and how to open it (the additional authenticated data). The index holds no value and no envelope, so nothing is stored
// twice: a value is in the store the record names, exactly once, and a key of `secrets:` that is one of the credentials is a record that says so (`alias`) and has no
// store of its own. It also holds nothing that changes when a value is written (the key id an envelope names, its version): those are read from the store when asked
// (`inspect`), so the index never goes stale because someone set a credential.
//
// The index itself is a sealed file: one v2 envelope (`vault.mjs`) naming the key it was sealed with, bound to `<tenant>/secret-index`, sealed under `MAX_INDEX_BYTES` and not the credential cap.
//
// Stores. `sealed-file`: the whole file is the envelope (a credential, a machine key's own file, a hosted account's client file), or a bare value a person or the installer
// put there (`plain`: held, not sealed by the vault). `sealed-field`: a JSON file with an envelope in one field (the GitHub App's records). `alias`: no value of its own.
// `container`: held by a hosted container in its own format (a Google account's sign-in, a WhatsApp or Telegram session), listed so the index is complete and never touched.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { ENTRY_TYPES, SECRET_CLASSES } from "./secret-schema.mjs";
import { credentialAad, envelopeInfo, isEnvelope, keyId, loadVaultKey, open, openSealed, seal, writeFileAtomic } from "./vault.mjs";

// The index is the product's own record, not a credential a person typed, so it is not held to the credential cap (`MAX_CREDENTIAL_BYTES`, 16 KB, which a live installation's
// 123 records already exceed): it grows with the number of secrets, and this bound (about 8 MB, tens of thousands of records) is only there to stop a runaway census.
export const MAX_INDEX_BYTES = 8 * 1024 * 1024;

const Roots = ["credentials", "clients", "github", "data"];

const StoreSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sealed-file"), root: z.enum(Roots), path: z.string().min(1), aad: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("sealed-field"), root: z.enum(Roots), path: z.string().min(1), field: z.string().min(1), aad: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("alias"), of: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("container"), where: z.string().min(1), root: z.enum(Roots).optional(), path: z.string().min(1).optional() }).strict(),
]);

export const RecordSchema = z
  .object({
    id: z.string().min(1),
    type: z.enum(ENTRY_TYPES),
    class: z.enum(SECRET_CLASSES),
    owner: z.string().nullable(),
    roles: z.array(z.string()),
    origin: z.enum(["machine-key", "credential", "orphan", "github", "hosted"]),
    note: z.string().nullable().default(null),
    store: StoreSchema,
  })
  .strict();

const IndexSchema = z.object({ version: z.literal(1), tenant: z.string().min(1), entries: z.array(RecordSchema) }).strict();

/** Where a store's file is, or null when the store has no file or its root is not known here. A path that would leave its root is refused. */
export function storePath(store, roots) {
  if (store.kind === "alias" || (store.kind === "container" && !(store.root && store.path))) return null;
  const root = roots[store.root];
  if (!root) return null;
  const base = resolve(root);
  const file = resolve(base, store.path);
  if (!file.startsWith(`${base}${sep}`)) throw new Error(`secret index: ${store.path} leaves ${store.root}`);
  return file;
}

/** The location a record occupies, so one stored value is never listed (or rekeyed) twice: `null` for a record with no store of its own. */
export const locationOf = (record) => {
  const { store } = record;
  if (store.kind === "alias") return null;
  if (store.kind === "container") return store.root && store.path ? `${store.root}:${store.path}` : null;
  return `${store.root}:${store.path}${store.kind === "sealed-field" ? `#${store.field}` : ""}`;
};

/** The envelope text a record's store holds, with what was read: `{ file, raw, text }`, or null when there is nothing (no file, no field, not a string). */
export function readStore(record, roots) {
  const { store } = record;
  if (store.kind !== "sealed-file" && store.kind !== "sealed-field") return null;
  const file = storePath(store, roots);
  if (file === null || !existsSync(file) || !statSync(file).isFile()) return null;
  const raw = readFileSync(file, "utf8");
  if (store.kind === "sealed-file") return { file, raw, text: raw.trim() === "" ? null : raw.trim() };
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    return { file, raw, text: null };
  }
  const value = json?.[store.field];
  return { file, raw, text: typeof value === "string" && value !== "" ? value : null };
}

/**
 * How a record's value is held now, read from the store: `{ present, scheme, kid }`. `scheme` is `vault` (an envelope), `plain` (a bare value),
 * `none` (no value there), `damaged` (it starts like an envelope but is not one that opens), `alias` or `container`.
 */
export function inspect(record, roots) {
  const { store } = record;
  if (store.kind === "alias") return { present: true, scheme: "alias", kid: null };
  if (store.kind === "container") {
    const file = storePath(store, roots);
    return { present: file === null ? null : existsSync(file), scheme: "container", kid: null };
  }
  const found = readStore(record, roots);
  if (found === null || found.text === null) return { present: false, scheme: "none", kid: null };
  const info = envelopeInfo(found.text);
  if (info === null) return { present: true, scheme: isEnvelope(found.text) ? "damaged" : "plain", kid: null };
  return { present: true, scheme: "vault", kid: info.kid };
}

/**
 * Replaces the envelope in a record's store with one sealed under `key`, when it is sealed under another key. Returns `current` (already sealed under this key),
 * `rekeyed`, or `skipped` (nothing sealed there). The new envelope is opened again before anything is written; the file is replaced atomically; and a file that
 * changed between the read and the write (a service wrote it meanwhile) is not overwritten: it throws, and the next run reads the new content.
 */
export function reseal(record, roots, { key, env }) {
  const found = readStore(record, roots);
  if (found === null || found.text === null) return "skipped";
  const info = envelopeInfo(found.text);
  if (info === null) return "skipped";
  if (info.kid === keyId(key)) return "current";
  const { aad } = record.store;
  const plain = openSealed(found.text, { aad, env });
  const next = seal(plain, { key, aad });
  if (open(next, { key, aad }) !== plain) throw new Error("secret index: the new envelope does not open");
  return writeResealed(record, found, next);
}

function writeResealed(record, found, next) {
  const { store } = record;
  let text;
  if (store.kind === "sealed-file") {
    text = `${next}\n`;
  } else {
    const json = JSON.parse(found.raw);
    json[store.field] = next;
    text = `${JSON.stringify(json, null, 2)}\n`;
  }
  if (readFileSync(found.file, "utf8") !== found.raw) throw new Error(`secret index: ${record.id} changed while it was being rekeyed; run it again`);
  writeFileAtomic(found.file, text);
  return "rekeyed";
}

/** The sealed index file: `read()` its records (null when there is none), `write()` them. */
export function openSecretIndex({ file, tenantId, env = process.env }) {
  const aad = credentialAad(tenantId, "secret-index");
  return {
    file,
    /** `{ entries }` or null when the file is not there. Throws when it is there and does not open or is not an index. */
    read() {
      if (!existsSync(file)) return null;
      const text = readFileSync(file, "utf8").trim();
      return IndexSchema.parse(JSON.parse(openSealed(text, { aad, env })));
    },
    /** Seals the records under the active key and replaces the file, unless it already holds exactly these records. Returns whether it wrote. */
    write(entries) {
      const body = canonical(tenantId, entries);
      const before = existsSync(file) ? safeRead(file, aad, env) : null;
      if (before === JSON.stringify(body)) return false;
      writeFileAtomic(file, `${seal(JSON.stringify(body), { key: loadVaultKey({ env, create: true }), aad, maxBytes: MAX_INDEX_BYTES })}\n`);
      return true;
    },
    /** Seals the records under the active key and replaces the file whatever it holds: how the index follows a rekey. */
    rewrite(entries) {
      writeFileAtomic(file, `${seal(JSON.stringify(canonical(tenantId, entries)), { key: loadVaultKey({ env, create: true }), aad, maxBytes: MAX_INDEX_BYTES })}\n`);
    },
    /** How the index file itself is sealed: `{ kid }`, or null when there is no file. */
    sealing() {
      if (!existsSync(file)) return null;
      const info = envelopeInfo(readFileSync(file, "utf8"));
      return info ? { kid: info.kid } : null;
    },
  };
}

function safeRead(file, aad, env) {
  try {
    return JSON.stringify(IndexSchema.parse(JSON.parse(openSealed(readFileSync(file, "utf8").trim(), { aad, env }))));
  } catch {
    return null;
  }
}

/** The index document for `entries`: parsed (so a bad record is an error here, not on a later read), one per location, in a fixed order. */
export function canonical(tenantId, entries) {
  const seen = new Set();
  const rows = [];
  for (const entry of [...entries].sort((a, b) => a.id.localeCompare(b.id))) {
    const record = RecordSchema.parse(entry);
    const at = locationOf(record);
    if (at !== null && seen.has(at)) continue;
    if (at !== null) seen.add(at);
    rows.push(record);
  }
  return IndexSchema.parse({ version: 1, tenant: tenantId, entries: rows });
}

/** Every file under `<credentials>/secrets/` that is named like a sealed key: `[name]`. */
export function sealedFilesIn(dir) {
  try {
    return readdirSync(join(dir, "secrets")).filter((name) => /^[a-z][a-z0-9-]{0,62}\.secret$/.test(name)).map((name) => name.slice(0, -".secret".length));
  } catch {
    return [];
  }
}
