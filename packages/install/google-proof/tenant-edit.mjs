// LOR-800: what the Google wizard proof changes in the tenant file between `install.sh --skip-up` and the install that starts the services: the services the proof does not use are
// taken out (the connector proof's trimming, imported as it is), three people are declared, and ONE Google account is added the old way (by hand in the tenant file, a plain client file, its
// address pinned), so the install already runs `gws-accounts` when the wizard adds the second. Pure functions on a `yaml` Document, so the same code runs in the installation (`steps.mjs`).
import { declareRoles as declare } from "../connector-proof/tenant-edit.mjs";

export { trimTenant } from "../connector-proof/tenant-edit.mjs";

/**
 * The people of the proof, besides the installation's owner (an administrator: every capability):
 *  - `keyholder`  `connectors.add_supported`, `credentials.write` and `browsers.add`: what the wizard needs (the connector, its client file, a browser to sign in on)
 *  - `supporter`  `connectors.add_supported` only
 *  - `custom`     `connectors.add_custom` and `credentials.write`
 * Every role also holds `settings.read` (the area opens); nobody holds `settings.write`, which holds every addition.
 */
export const PEOPLE = Object.freeze({
  keyholder: { email: "keyholder@example.test", role: { name: "google-adders", grants: ["settings.read", "connectors.add_supported", "credentials.write", "browsers.add"] } },
  supporter: { email: "supporter@example.test", role: { name: "supported-adders", grants: ["settings.read", "connectors.add_supported"] } },
  custom: { email: "custom@example.test", role: { name: "custom-adders", grants: ["settings.read", "connectors.add_custom", "credentials.write"] } },
});

export const declareRoles = (doc) => declare(doc, PEOPLE);

/** Appends `server` to the tenant's servers and its name to the mounts of the voice at `voice`: what a person does by hand to add a Google account the old way (docs/servers/gws.md, "Several accounts"). */
export function addServer(doc, server, voice = 0) {
  doc.get("servers").add(doc.createNode(server));
  const mounts = doc.getIn(["voices", voice, "servers"], true);
  if (!mounts) throw new Error(`voice ${voice} of the tenant has no list of servers`);
  mounts.add(doc.createNode(server.name));
  return doc;
}
