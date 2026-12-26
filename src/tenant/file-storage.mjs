// What `storage.files` of a tenant file means to the renderers (`docs/develop/servers/file-storage.md`), in one place: the head's file strategies
// for `librechat.yaml`, the environment the S3 client and the signed links read, and the names of the bucket user's key.
// `null` is "files stay on the host": nothing is rendered, which is what an installation without the block has always had.

/** The head's AWS variables for the bucket user's key; what the S3 client reads (`packages/api/src/cdn/s3.ts`). */
export const FILES_ACCESS_KEY_ENV = "AWS_ACCESS_KEY_ID";
export const FILES_SECRET_KEY_ENV = "AWS_SECRET_ACCESS_KEY";

/**
 * The names, in `credentials`, under which Settings keeps what reaches the store. Each is written once, under the head's own variable name (`render-env.mjs`),
 * and never under its own: an entry left behind after the key is no longer used must not reach the head's environment.
 */
export const FILES_CREDENTIAL_REFS = Object.freeze({ accessKeyId: "FILES_S3_ACCESS_KEY_ID", secretAccessKey: "FILES_S3_SECRET_ACCESS_KEY", connectionString: "FILES_AZURE_CONNECTION_STRING" });

/** The names in `credentials` that `storage.files` of a tenant reads. */
export function fileCredentialRefs(tenant) {
  const files = tenant?.storage?.files;
  return [files?.credentials?.accessKeyId, files?.credentials?.secretAccessKey, files?.connectionString].filter((ref) => typeof ref === "string");
}

/** Which store a `storage.files` block names: two blocks with another answer keep files in two places. */
const storeOf = (files) => {
  if (files?.kind === "s3") return JSON.stringify(["s3", files.bucket, files.endpoint ?? ""]);
  if (files?.kind === "azure-blob") return JSON.stringify(["azure-blob", files.account ?? "", files.container ?? "files"]);
  return "local";
};

/**
 * Why `storage.files` may not go from `before` to `after` while the head holds `counts` files (`{ local, s3, azure_blob }`, avatars aside), or null. A file record
 * keeps the store it was written to, so once it has one, the kind and the bucket stay; the key and the per-kind choice do not move anything.
 * @returns {{ code: "files_unknown"|"files_on_host"|"files_in_store", message: string } | null}
 */
export function storageLock(before, after, counts) {
  if (storeOf(before) === storeOf(after)) return null;
  if (!counts) return { code: "files_unknown", message: "The files of this installation could not be counted, so where they are kept was not changed. Try again from the page." };
  if (before?.kind !== "s3" && before?.kind !== "azure-blob") {
    if (!counts.local) return null;
    return {
      code: "files_on_host",
      message: after?.kind === "azure-blob"
        ? `This server already holds ${counts.local} files, so this is not done from Settings: set storage.files in the tenant file and run \`veractl up\`. The files stay on the server and are still read from it.`
        : `This server already holds ${counts.local} files, and moving them is not done from Settings: set storage.files in the tenant file, run \`veractl up\`, then \`veractl files migrate\`.`,
    };
  }
  const stored = before.kind === "s3" ? counts.s3 : counts.azure_blob;
  if (!stored) return null;
  const where = before.kind === "s3" ? `the bucket ${before.bucket}` : `the container ${before.container ?? "files"}`;
  return { code: "files_in_store", message: `There are ${stored} files in ${where}: with another bucket or kind they would no longer open. The key can still be changed.` };
}

/** The installation's S3 file storage, or `null` when its files stay on the host. */
export function fileStorageOf(tenant) {
  const files = tenant.storage?.files;
  if (files === undefined || files.kind !== "s3") return null;
  return {
    bucket: files.bucket,
    region: files.region,
    endpoint: files.endpoint ?? "",
    forcePathStyle: files.forcePathStyle === true,
    urlExpirySeconds: files.urlExpirySeconds,
    // A voice's avatar is written into the head's static config, which a signed link would outlive: it never goes to the bucket.
    strategies: { default: "s3", avatar: "local", ...(files.types ?? {}) },
    credentials: files.credentials ?? null,
  };
}

/** The installation's Azure Blob file storage, or `null`. The container is private always: the head serves what is in it (`Files/Azure/tenantPrivate.js`). */
export function azureStorageOf(tenant) {
  const files = tenant.storage?.files;
  if (files === undefined || files.kind !== "azure-blob") return null;
  return {
    account: files.account ?? "",
    container: files.container ?? "files",
    connectionString: files.connectionString ?? null,
    // A voice's avatar is written into the head's static config and an avatar is small: they stay on the host, as with a bucket.
    strategies: { default: "azure_blob", avatar: "local", ...Object.fromEntries(Object.entries(files.types ?? {}).map(([type, kind]) => [type, kind === "local" ? "local" : "azure_blob"])) },
  };
}

/** The keys of `librechat.yaml` that choose the strategies: `fileStrategy` as well as `fileStrategies`, because the head refreshes a person's avatar only when `fileStrategy` itself is `s3`. */
export function fileStrategyConfig(tenant) {
  const s3 = fileStorageOf(tenant);
  if (s3 !== null) return { fileStrategy: "s3", fileStrategies: s3.strategies };
  const azure = azureStorageOf(tenant);
  return azure === null ? {} : { fileStrategy: "azure_blob", fileStrategies: azure.strategies };
}
