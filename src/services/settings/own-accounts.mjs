// Connecting one's own account, as the Settings service judges it (`ACCOUNT_KINDS`, `capabilities.mjs`): which kind a connector of the catalog is, what a
// person's own one takes, and the words of a refusal. Connecting one's own is everybody's unless `notAllowed` refuses it; one by its address or a command
// (not in the catalog) and a database (its address is what the person typed, and the installation connects to it from inside) stay a capability.
//
// Pure: no I/O.
import { accountAccess, accountRefused } from "../../tenant/capabilities.mjs";
import { CAPABILITY } from "./fields.mjs";

/** The kind of account a catalog entry connects: one of `ACCOUNT_KINDS`, or `"database"`. */
export function accountKindOfEntry(entry) {
  if (entry?.id === "github") return "github";
  if (entry?.auth?.kind === "hosted") return "google";
  if (entry?.auth?.kind === "messaging") return entry.auth.hosted === "openwa" ? "whatsapp" : "telegram";
  return entry?.auth?.kind === "database" ? "database" : "services";
}

/** The kind of account `server` connects (`accountKindOfEntry`), or null for a connector the catalog does not list. */
export function accountKindOf(server, catalog) {
  const id = catalog.match(server);
  return id ? accountKindOfEntry(catalog.get?.(id)) : null;
}

/** What a connector of `kind` is besides the App or database it names: GitHub's and a database's are services from the list too. */
const listedAs = (kind) => (kind === "database" || kind === "github" ? "services" : kind);

/** The refused kind that keeps `email` from connecting a connector of `kind`, or null: GitHub's is refused with GitHub or with the list's services. */
export const refusedKind = (tenant, email, kind) => [...new Set([kind === "database" ? "services" : kind, listedAs(kind)])].find((each) => accountRefused(tenant, email, each)) ?? null;

/** Whether connecting their own account of the catalog entry's kind is `email`'s without a capability. */
export const entryIsOpen = (tenant, email, entry) => {
  const kind = accountKindOfEntry(entry);
  return kind !== "database" && refusedKind(tenant, email, kind) === null && accountAccess(tenant, email, listedAs(kind)) === "open";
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
  const refused = refusedKind(tenant, email, kind);
  if (refused !== null) return { refused: refusedMessage(refused) };
  if (kind !== "database" && accountAccess(tenant, email, listedAs(kind)) === "open") return { open: true };
  return { capability: CAPABILITY.addSupported };
}
