// Connecting one's own account, as the Settings service judges it (`ACCOUNT_KINDS`, `capabilities.mjs`): which kind a connector of the catalog is, what a
// person's own one takes, and the words of a refusal. Connecting one's own is everybody's unless `notAllowed` refuses it; one by its address or a command
// (not in the catalog) and a database (its address is what the person typed, and the installation connects to it from inside) stay a capability.
//
// Pure: no I/O.
import { accountAccess, accountRefused } from "../../tenant/capabilities.mjs";
import { CAPABILITY } from "./fields.mjs";

/** The kind of account a catalog entry connects: one of `ACCOUNT_KINDS`, or `"database"`. */
export function accountKindOfEntry(entry) {
  if (entry?.auth?.kind === "hosted") return "google";
  if (entry?.auth?.kind === "messaging") return entry.auth.hosted === "openwa" ? "whatsapp" : "telegram";
  return entry?.auth?.kind === "database" ? "database" : "services";
}

/** The kind of account `server` connects (`accountKindOfEntry`), or null for a connector the catalog does not list. */
export function accountKindOf(server, catalog) {
  const id = catalog.match(server);
  return id ? accountKindOfEntry(catalog.get?.(id)) : null;
}

/** Whether connecting their own account of the catalog entry's kind is `email`'s without a capability. */
export const entryIsOpen = (tenant, email, entry) => {
  const kind = accountKindOfEntry(entry);
  return kind !== "database" && accountAccess(tenant, email, kind) === "open";
};

const NAMES = { google: "a Google account", services: "a service from the list", whatsapp: "WhatsApp", telegram: "Telegram", browser: "a browser", machine: "a machine", plan: "a Claude or ChatGPT plan", github: "GitHub" };

/** What a person is told when their `kind` is refused. */
export const refusedMessage = (kind) => `Your administrator does not allow connecting ${NAMES[kind]} here.`;

/**
 * What `email` needs to connect (or change) their own connector of `kind` (`accountKindOf`): `{ refused }` with the words, `{ open: true }` when it is
 * everybody's, else `{ capability }`, as before it was.
 */
export function ownConnectorNeeds(tenant, email, kind) {
  if (kind === null) return { capability: CAPABILITY.addCustom };
  const account = kind === "database" ? "services" : kind;
  if (accountRefused(tenant, email, account)) return { refused: refusedMessage(account) };
  if (kind !== "database" && accountAccess(tenant, email, account) === "open") return { open: true };
  return { capability: CAPABILITY.addSupported };
}
