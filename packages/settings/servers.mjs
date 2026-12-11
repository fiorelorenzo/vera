// What a server of the tenant file is, as far as who may touch it goes. Kept apart from `changes.mjs` so that `personal.mjs` (whose
// rules `changes.mjs` applies) can use it without the two importing each other.
import { featureOf } from "@assistant/core/tenant.mjs";
import { isBrowserMount } from "../browser-guard/gated-tools.mjs";
import { isDatabaseServer } from "./connector-catalog/database.mjs";

/** A WhatsApp or Telegram account the installation hosts (LOR-937): a person's own, in a container of the installation's own project. */
export const isMessagingServer = (server) => (server?.hosted?.kind === "openwa" || server?.hosted?.kind === "telegram") && server.transport?.kind === "streamable-http";

/** A server the installation runs or reaches on this machine (a service of its own, a browser mount, a local process or address). */
export function isInstallServer(server) {
  if (featureOf(server) !== undefined || server.name === "websearch" || isBrowserMount(server.name)) return true;
  // LOR-937: a person's WhatsApp or Telegram account is theirs to add, link and remove, like a Google account (the address is the loopback of the installation's own container, but what it reaches is their account).
  if (isMessagingServer(server)) return false;
  // LOR-800: a Google account the installation hosts is a connector a person adds, checks and removes (its address is the loopback of the installation's own container, but what it reaches is a Google account).
  if (server.hosted?.kind === "google-workspace" && server.transport?.kind === "streamable-http") return false;
  // LOR-834: a PostgreSQL connector (the launcher of the head's image on one credential) is a connector a person adds, checks and removes; its process is the image's, and what it reaches is the database the person named.
  if (isDatabaseServer(server)) return false;
  const transport = server.transport ?? {};
  if (transport.kind !== "streamable-http") return true;
  try {
    return new URL(transport.url).protocol !== "https:";
  } catch {
    return true;
  }
}

export const refsOfServer = (server) => [server.auth?.ref, server.auth?.clientIdRef, server.auth?.clientSecretRef, ...Object.values(server.transport?.env ?? {})].filter(Boolean);
