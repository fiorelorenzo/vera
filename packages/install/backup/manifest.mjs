// LOR-778: what an archive says about itself. The manifest is the first entry of every archive; a restore reads it, checks it against the
// machine it is asked to restore onto, and only then touches anything. It lists the entries in the order they follow, so a stream that has
// an entry the manifest does not name (or lacks one it does) is a damaged archive, not a surprise halfway through.
//
// Entries, by `kind`:
//   tree     a directory's selected paths as a tar; `key` says which place of an installation it belongs to (`TREE_KEYS`)
//   history  the tenant's git history as a `git fast-export` stream (the working files travel as the `tenant` tree)
//   mongo    the head's database as a `mongodump --archive --gzip` stream
//   volume   a docker volume's files as a tar, with the labels it carried (a made browser profile IS its labels)
//   profile  a chrome user-data directory of another machine, to be put into a browser profile volume of this one
import { createHash } from "node:crypto";

export const FORMAT = 1;
export const PRODUCT = "assistant";

/** The places of an installation a tree can belong to. A restore maps each to a directory of the machine it restores onto. */
export const TREE_KEYS = ["tenant", "config", "credentials", "credentials-shared", "state", "svc-state", "skills", "artifacts", "push", "data", "gws-accounts"];

export const KINDS = ["tree", "history", "mongo", "volume", "profile"];
const ID = /^[a-z][a-z0-9-]{0,62}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const KEY = /^[a-z][a-z0-9:-]{0,80}$/;

/** A problem with a manifest, in words the owner reads. */
export class ManifestError extends Error {
  constructor(message) {
    super(message);
    this.name = "ManifestError";
  }
}

/**
 * @param {{ tenantId: string, source: { kind: "install" | "devbox" }, entries: object[], createdAt?: string, version?: string }} input
 */
export function buildManifest({ tenantId, source, entries, createdAt = new Date().toISOString(), version }) {
  const manifest = { format: FORMAT, product: PRODUCT, createdAt, tenantId, source, entries };
  if (version) manifest.version = version;
  validateManifest(manifest);
  return manifest;
}

/** Throws a `ManifestError` naming the first thing wrong. Returns the manifest when it is sound. */
export function validateManifest(manifest) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) throw new ManifestError("the manifest is not an object");
  if (manifest.product !== PRODUCT) throw new ManifestError("this is not a backup of this product");
  if (manifest.format !== FORMAT) {
    throw new ManifestError(manifest.format > FORMAT ? `this backup has format ${manifest.format}; this version reads format ${FORMAT}: update the product first` : `this backup has format ${manifest.format}, which this version no longer reads`);
  }
  if (!ID.test(String(manifest.tenantId))) throw new ManifestError("the manifest names no valid tenant id");
  if (!["install", "devbox"].includes(manifest.source?.kind)) throw new ManifestError("the manifest does not say where the backup came from");
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) throw new ManifestError("the manifest lists no entries");
  const seen = new Set();
  for (const entry of manifest.entries) {
    if (entry === null || typeof entry !== "object") throw new ManifestError("an entry of the manifest is not an object");
    if (!KINDS.includes(entry.kind)) throw new ManifestError(`an entry has a kind this version does not know (${String(entry.kind).slice(0, 30)})`);
    if (!KEY.test(String(entry.key))) throw new ManifestError("an entry has no valid key");
    const id = `${entry.kind}:${entry.key}`;
    if (seen.has(id)) throw new ManifestError(`the entry ${id} is listed twice`);
    seen.add(id);
    if (entry.kind === "tree") {
      if (!TREE_KEYS.includes(entry.key)) throw new ManifestError(`a tree is for a place this version does not know (${entry.key})`);
      if (!Array.isArray(entry.paths) || entry.paths.some((p) => !safeRelative(p))) throw new ManifestError(`the tree ${entry.key} lists a path that leaves its directory`);
      if (entry.whole !== true && entry.paths.length === 0) throw new ManifestError(`the tree ${entry.key} lists nothing`);
    }
    if (entry.kind === "volume") {
      if (!NAME.test(String(entry.volume ?? ""))) throw new ManifestError(`the volume entry ${entry.key} names no valid volume`);
      if (entry.labels !== undefined && (entry.labels === null || typeof entry.labels !== "object" || Object.values(entry.labels).some((v) => typeof v !== "string"))) throw new ManifestError(`the volume ${entry.key} has labels that are not text`);
    }
    if (entry.kind === "profile" && !/^[a-z][a-z0-9-]{1,31}$/.test(String(entry.profile ?? ""))) throw new ManifestError("a browser profile entry names no valid profile");
  }
  return manifest;
}

/** A path inside a tree: relative, no `..`, no empty parts, no leading dash. */
export function safeRelative(path) {
  if (typeof path !== "string" || path === "" || path.startsWith("/") || path.startsWith("-") || path.includes("\0")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** The entries a stream carried against the ones the manifest promised: the first difference, or null. */
export function firstMismatch(manifest, metas) {
  const listed = manifest.entries;
  for (let i = 0; i < Math.max(listed.length, metas.length); i += 1) {
    const a = listed[i];
    const b = metas[i];
    if (!a) return `the archive carries an entry (${b.kind}:${b.key}) that its manifest does not list`;
    if (!b) return `the manifest lists ${a.kind}:${a.key}, which the archive does not carry`;
    if (a.kind !== b.kind || a.key !== b.key) return `the archive carries ${b.kind}:${b.key} where its manifest lists ${a.kind}:${a.key}`;
  }
  return null;
}

/** `assistant-<id>-<UTC stamp>.asbk`: sortable, and the only shape the product lists or prunes. */
export function archiveName(tenantId, at = new Date()) {
  const stamp = at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `assistant-${tenantId}-${stamp}.asbk`;
}
export const ARCHIVE_NAME = /^assistant-[a-z][a-z0-9-]{0,62}-\d{8}T\d{6}Z\.asbk$/;

/** A short stable digest of a manifest's entry list, for a log line. */
export const manifestDigest = (manifest) => createHash("sha256").update(JSON.stringify(manifest.entries.map((e) => `${e.kind}:${e.key}`))).digest("hex").slice(0, 12);
