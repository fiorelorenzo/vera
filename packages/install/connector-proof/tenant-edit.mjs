// LOR-772, LOR-773: what the connector proof changes in the tenant file between `install.sh --skip-up` and the install that starts the services. The trimming (memory, the watch, the
// pages and the other services the proof does not use, and the voice's mounts of them) is the GitHub proof's, imported as it is. The roles are this proof's: who may add what.
//
// Pure functions on a `yaml` Document, so the same code runs in the installation (`steps.mjs`) and is tested against a scaffolded tenant.
export { trimTenant, TRIMMED_FEATURES, TRIMMED_SERVERS } from "../github-proof/tenant-edit.mjs";

/**
 * The people of the proof and what each holds. Every role but the administrators' holds `settings.read` (the area opens) and the one capability that is its point; nobody holds
 * `settings.write`, which would hold every addition (`IMPLIED` in `capabilities.mjs`).
 *  - `root`       a member of the administrators' role: every capability (the installation's owner is one too, and signs every step that needs no particular person)
 *  - `custom`     `connectors.add_custom` only: adds a connector by its address
 *  - `supported`  `connectors.add_supported` only: adds one from the catalog
 *  - `keyholder`  `connectors.add_supported` and `credentials.write`: what a catalog connector that wants a key needs, since a key is a credential
 */
export const PEOPLE = Object.freeze({
  root: { email: "root@example.test", role: { name: "administrators", admin: true, grants: [] } },
  custom: { email: "custom@example.test", role: { name: "custom-adders", grants: ["settings.read", "connectors.add_custom"] } },
  supported: { email: "supported@example.test", role: { name: "supported-adders", grants: ["settings.read", "connectors.add_supported"] } },
  keyholder: { email: "keyholder@example.test", role: { name: "key-adders", grants: ["settings.read", "connectors.add_supported", "credentials.write"] } },
});

/** Declares one role per person of `PEOPLE`, replacing any list the file has (`capabilities: {}`: nothing of the head's own feature permissions beyond the defaults). */
export function declareRoles(doc, people = PEOPLE) {
  doc.set("roles", Object.values(people).map(({ email, role }) => ({ name: role.name, capabilities: {}, members: [email], ...(role.admin ? { admin: true } : { grants: role.grants }) })));
  return doc;
}
