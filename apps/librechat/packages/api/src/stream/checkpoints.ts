import { checkpointOwnerNamespacePrefix, installationTenantId } from '@librechat/data-schemas';
export {
  DEFAULT_CHECKPOINT_TTL_SECONDS,
  checkpointOwnerNamespacePrefix,
  createCheckpointNamespace,
} from '@librechat/data-schemas';

/**
 * TENANT-ONLY: a tenant a run made before isolation may carry, beside its record's: none, where the record is the
 * installation's, which is what the stamp gave one tenant.
 */
export function isFromBeforeIsolation(tenantId: string | undefined | null): boolean {
  return !!tenantId && tenantId === installationTenantId();
}

/** Whether a checkpoint namespace is this owner's, as written now or before isolation gave the installation's records a tenant. */
export function ownsCheckpointNamespace(
  namespace: string | undefined | null,
  userId: string,
  tenantId?: string,
): namespace is string {
  if (!namespace) {
    return false;
  }
  return (
    namespace.startsWith(checkpointOwnerNamespacePrefix(userId, tenantId)) ||
    (isFromBeforeIsolation(tenantId) &&
      namespace.startsWith(checkpointOwnerNamespacePrefix(userId, undefined)))
  );
}
