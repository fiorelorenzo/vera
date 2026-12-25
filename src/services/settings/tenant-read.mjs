// The tenant file as the per-request reads take it (the caller's identity, the Accounts API). The head asks `/v1/accounts/route` before
// every model call, and checking a tenant file of a few tens of servers against the schema takes 50 ms and more, several times over in
// one turn: it is checked once per content.
import { parse as parseYaml } from "yaml";
import { parseTenantText } from "../../tenant/tenant.mjs";

let last = { text: null, tenant: null };
let written = { text: null, doc: null };

/**
 * `parseTenantText(text)`, kept for the last text seen. The key is the whole content and the check reads nothing else, so any change of
 * the file is checked again; each caller gets a copy of its own. A file that does not load throws every time, and nothing is kept.
 * @param {string} text the tenant file as just read
 */
export function keptTenant(text) {
  if (last.text !== text) last = { text, tenant: parseTenantText(text, "tenant.yaml") };
  return structuredClone(last.tenant);
}

/** The file as written, without the loader's defaults, parsed once per content: what `resolveModel` reads the administrator's choices from. Read only. */
export function keptDoc(text) {
  if (written.text !== text) written = { text, doc: parseYaml(text) };
  return written.doc;
}
