// What `storage.files` of a tenant file means to the renderers (`docs/servers/file-storage.md`), in one place: the head's file strategies
// for `librechat.yaml`, the environment the S3 client and the signed links read, and the names of the bucket user's key.
// `null` is "files stay on the host": nothing is rendered, which is what an installation without the block has always had.

/** The head's AWS variables for the bucket user's key; what the S3 client reads (`packages/api/src/cdn/s3.ts`). */
export const FILES_ACCESS_KEY_ENV = "AWS_ACCESS_KEY_ID";
export const FILES_SECRET_KEY_ENV = "AWS_SECRET_ACCESS_KEY";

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
