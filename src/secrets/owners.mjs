// Whose each sealed value is: the owner of the record the additional data names, read from where the record itself says it, never from whoever asks. The vault seals a
// value with its owner's key and opens it only where the key it names is that owner's (`vault.mjs`). `null` is the installation.
import { normalizeEmail } from "../tenant/capabilities.mjs";
import { isPersonal, ownerOf } from "../services/settings/personal.mjs";
import { refsOfServer } from "../services/settings/servers.mjs";
import { typedSecrets } from "./secret-schema.mjs";

const mentions = (value, ref) => value === ref || (value !== null && typeof value === "object" && Object.values(value).some((each) => mentions(each, ref)));

/**
 * The owner of a credential of the tenant: a person when every connector and key that names it is that person's own, and nothing else in the file names it (a model
 * provider, a shared connector): what the installation also uses is the installation's, and outlives the person.
 */
function ownerOfCredential(tenant, ref) {
  const { credentials: _names, servers = [], secrets, ...rest } = tenant;
  if (mentions(rest, ref) || mentions(servers.filter((server) => !isPersonal(server)), ref)) return null;
  const owners = new Set(servers.filter((server) => isPersonal(server) && refsOfServer(server).includes(ref)).map(ownerOf));
  for (const entry of typedSecrets(secrets).values()) if (entry.credential === ref) owners.add(entry.class === "personal" && entry.owner ? normalizeEmail(entry.owner) : null);
  const [only] = owners;
  return owners.size === 1 && only ? { email: only } : null;
}

/**
 * The owner of the record `aad` names (`<tenant id>/<name>`): `{ userId }` or `{ email }` of a person, or null. The names that carry the person in themselves (a
 * person's own API keys, their GitHub sign-in) and the secret index need no tenant file; a credential or a `secrets:` key is asked of `tenant`. A file sealed under
 * a name the tenant file no longer gives anyone (a removed key, a Google account's OAuth client) is the installation's.
 */
export function ownerOfAad(aad, tenant) {
  const slash = aad.indexOf("/");
  const tenantId = aad.slice(0, slash);
  const name = aad.slice(slash + 1);
  if (name === "secret-index") return null;
  const person = /^own-keys\/([^./]+)\./.exec(name) ?? /^github-user\/([^/]+)$/.exec(name);
  if (person) return { userId: person[1] };
  if (tenant?.id !== tenantId) throw new Error(`vault: whose ${name} is can only be asked of the tenant file of ${tenantId}`);
  if (name.startsWith("secrets/")) {
    const entry = typedSecrets(tenant.secrets).get(name.slice("secrets/".length));
    return entry?.class === "personal" && entry.owner && entry.credential === null ? { email: normalizeEmail(entry.owner) } : null;
  }
  return Object.hasOwn(tenant.credentials ?? {}, name) ? ownerOfCredential(tenant, name) : null;
}
