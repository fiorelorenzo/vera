// The one place that says whether the value of a machine key may be handed to anyone at all, whatever its grants. Settings applies it when a key is
// made or set; the secrets broker (`src/services/secrets-broker`), which hands the value out, applies it again at every lease, to what the tenant file says now.
import { NEW_REF, editableRefs, managedRefs } from "./changes.mjs";
import { codeRefsOf } from "./code.mjs";
import { refsOfPersonal } from "./personal.mjs";
import { credentialWithheld } from "./secret-rules.mjs";

/**
 * A reason a value of this key must not be given out, or null: the rule a change from the head is held to (`secret-rules.mjs`), applied to what the file holds now.
 * `entry` is a typed entry (`secret-schema.mjs`), `tenant` the loaded tenant and `config` the raw parsed tenant file.
 */
export function withheldReason(tenant, config, entry) {
  if (typeof entry.credential !== "string") return null;
  return credentialWithheld(entry.credential, { credentials: tenant.credentials, managed: new Set([...managedRefs(tenant), ...codeRefsOf(config)]), editable: editableRefs(tenant), personal: refsOfPersonal(config, "", { others: true }), newRef: NEW_REF });
}
