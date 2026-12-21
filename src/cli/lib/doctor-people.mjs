// The doctor's `people-addresses` row (LOR-1466): head accounts whose address no roster lists while the file still keys personal things to the address they had.
//
// A person is known to the tenant file by their email address. When the provider changes it, the head takes the new one at the next sign-in, and the file still says
// the old one: the person is a member now, and their voices, browser profiles and connectors (owned by the old address) and the push routing of their inbox sender
// are no longer theirs. What ties the account to the old address is the one id the file does keep: `inbox.senders[].userId` (and `access.ownerUserId` for the
// owner), with the address that sender was written for. The row names each such account, the address the file knows them by and what it holds, so an administrator
// finds them before the person reports a missing voice. Read-only: People's "Change address" is the repair.
//
// An unlisted account with nothing tied to another address is not reported: a member of a domain, or someone whose access ended, is not a rename.
import { join } from "node:path";
import { listHeadAccounts } from "../../install/oidc-accounts.mjs";
import { holdingsOf } from "../../tenant/address-slots.mjs";
import { normalizeEmail, ownerEmail } from "../../tenant/capabilities.mjs";
import { clientsDir as installClientsDir } from "../../tenant/install.mjs";

const NAME = "people-addresses";

const listedBy = (tenant) => new Set([ownerEmail(tenant), ...(tenant.roles ?? []).flatMap((role) => role.members ?? []).map(normalizeEmail)].filter(Boolean));

/**
 * The accounts of `accounts` (`[{ id, email }]`) that a rename left behind: not listed by any roster, with the file keying an inbox sender (or the owner) of their id to another
 * address. Each is `{ id, email, was, voices, servers, secrets, senders, owner }`, where `was` is the address (or addresses) the file knows them by.
 */
export function strandedAccounts(tenant, accounts) {
  const listed = listedBy(tenant);
  const owner = ownerEmail(tenant);
  const stranded = [];
  for (const account of accounts) {
    const email = normalizeEmail(account.email);
    if (email === "" || account.id === "" || listed.has(email)) continue;
    const senders = (tenant.inbox?.senders ?? []).filter((sender) => String(sender.userId) === account.id);
    const was = new Set(senders.map((sender) => normalizeEmail(sender.email)).filter((address) => address !== "" && address !== email));
    const isOwnerAccount = owner !== null && String(tenant.access?.ownerUserId ?? "") === account.id;
    if (isOwnerAccount && owner !== email) was.add(owner);
    if (was.size === 0) continue;
    const held = [...was].map((address) => holdingsOf(tenant, address));
    stranded.push({
      id: account.id,
      email,
      was: [...was],
      voices: held.flatMap((h) => h.voices),
      servers: held.flatMap((h) => h.servers),
      secrets: held.flatMap((h) => h.secrets),
      senders: senders.map((sender) => String(sender.name)),
      owner: isOwnerAccount,
    });
  }
  return stranded;
}

const phrase = (label, names) => (names.length > 0 ? `${label} ${names.join(", ")}` : null);

/** One sentence for a stranded account: who, by which address the file knows them, and what they hold. */
export function describeStranded(person) {
  const holds = [phrase("voices", person.voices), phrase("servers (browser profiles, connectors)", person.servers), phrase("keys", person.secrets), phrase("push routing through the inbox sender", person.senders)].filter(Boolean);
  return `${person.email} (the file knows them as ${person.was.join(" and ")}${person.owner ? ", the owner" : ""}) holds ${holds.join("; ") || "nothing else"}`;
}

/**
 * @param {object} tenant a loaded tenant
 * @param {{ clientsDir?: string, base?: string, fetchImpl?: typeof fetch, accounts?: Array<{ id: string, email: string }> }} [deps] `accounts`: the head's accounts, when the caller has them
 * @returns {Promise<{ name: string, status: "pass"|"fail"|"skipped", reason?: string }>}
 */
export async function checkPeopleAddresses(tenant, { clientsDir = installClientsDir(), base = "http://127.0.0.1:3080", fetchImpl = fetch, accounts } = {}) {
  let list = accounts;
  if (list === undefined) {
    try {
      list = await listHeadAccounts({ credentialDir: join(clientsDir, tenant.id), base, fetchImpl });
    } catch (err) {
      // The head's own row reports a head that is down, and a login that is missing is `openid-accounts`'s to say: here it is only unknown.
      return { name: NAME, status: "skipped", reason: `the head's accounts could not be read (${err.message})` };
    }
  }
  const stranded = strandedAccounts(tenant, list);
  if (stranded.length === 0) return { name: NAME, status: "pass", reason: "every account that holds personal things is listed by its address" };
  const people = stranded.map(describeStranded).join("; ");
  return { name: NAME, status: "fail", reason: `${stranded.length === 1 ? "an account was" : `${stranded.length} accounts were`} renamed at the provider and not in the file: ${people}. They are members now and have lost these. Change the address in Settings, People and roles, on their row` };
}
