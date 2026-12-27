// Connecting one's own account, as the Settings service judges it (`capabilities.mjs`, "ACCOUNT_KINDS"): which kind a connector of the catalog is, what a person's
// own one takes, and the words of a refusal. Each kind is under a permission an administrator gives; one by its address or a command (not in the catalog) and a
// database (its address is what the person typed, and the installation connects to it from inside) stay the capabilities they were.
//
// Pure: no I/O.
import { accountAccess, ownerEmail } from "../../tenant/capabilities.mjs";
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

/** Whether `email` holds the permission of the catalog entry's kind. */
export const entryIsOpen = (tenant, email, entry) => {
  const kind = accountKindOfEntry(entry);
  return kind !== "database" && accountAccess(tenant, email, kind) === "open";
};

const NAMES = { google: "a Google account", services: "a service from the list", whatsapp: "WhatsApp", telegram: "Telegram", browser: "a browser", machine: "a machine", plan: "a Claude or ChatGPT plan", github: "GitHub", key: "an API key of your own" };

/** What a person with no permission for `kind` is told: that there is one, and who gives it. */
export const refusedMessage = (tenant, kind) => `Connecting ${NAMES[kind]} takes a permission: ask your administrator (${ownerEmail(tenant)}).`;

/**
 * What `email` needs to connect (or change) their own connector of `kind` (`accountKindOf`): `{ refused }` with the words, `{ open: true }` with the kind's
 * permission, else `{ capability }`, as before there was one.
 */
export function ownConnectorNeeds(tenant, email, kind) {
  if (kind === null) return { capability: CAPABILITY.addCustom };
  const account = kind === "database" ? "services" : kind;
  const access = accountAccess(tenant, email, account);
  if (access === null) return { refused: refusedMessage(tenant, account) };
  if (kind !== "database" && access === "open") return { open: true };
  return { capability: CAPABILITY.addSupported };
}
