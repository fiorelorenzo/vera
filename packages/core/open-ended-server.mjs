// LOR-772, LOR-773: which servers the agent sync may mount without listing their tools.
//
// The sync lists a server's tools through the sync account's own connection and gives each voice the keys of the ones it keeps. A connector each person
// signs in to (`auth.kind` `oauth` or `oauth-user`) that a person has just added from Settings has no such list yet: the sync account has not signed in
// to it, and refusing to sync would leave the whole installation on its last voices for want of one sign-in. Its voices mount the server's pin instead,
// which the head expands, at run time, into the tools of the connection of whoever is asking.
//
// That is safe only for a server that asks first for every tool nobody classified (`gateUnclassified`, which the wizards always write) and that no voice
// narrows by name: a `deny` or a `keep` is a promise about named tools, and one that is not kept because the tools are not known is a hole.

import { isBrowserMount } from "../browser-guard/gated-tools.mjs";

/** The head's "every tool of this server" key: `Constants.mcp_all`, `Constants.mcp_delimiter` and the server's name (the fork's data provider). */
export const ALL_TOOLS_PIN = "sys__all__sys_mcp_";

/**
 * @param {{ name?: string, auth?: { kind?: string }, gateUnclassified?: boolean }} server
 * @param {unknown[]} keepOwners the voices that name a `keep` list for this server
 * @param {unknown[]} denyOwners the voices that name a `deny` list for this server
 */
export const isOpenEnded = (server, keepOwners, denyOwners) =>
  (server.auth?.kind === "oauth" || server.auth?.kind === "oauth-user") && server.gateUnclassified === true && keepOwners.length === 0 && denyOwners.length === 0;

/**
 * A connector a person added for themselves (LOR-838): a server with an owner that is not a browser mount (those belong to the installation and are
 * listed through the sync account's own connection). The head answers each person only for the servers they reach, and the sync account does not reach
 * another person's: its tools are listed by its owner's connection alone.
 */
export const isPersonalConnector = (server) => Boolean(server.owner) && !isBrowserMount(server.name);

/**
 * Whether the sync cannot list a server's tools because it is somebody else's own connector. The sync signs in to the head as one account; the head answers
 * it for that account's own connectors as for a shared one (LOR-839: the owner's own accounts, moved to the Connections page, keep their voices' tool lists,
 * eager tools and deny lists), and for nobody else's.
 * @param {{ name?: string, owner?: string }} server
 * @param {string} syncEmail the account the sync signs in as
 */
export const isOthersConnector = (server, syncEmail) =>
  isPersonalConnector(server) && String(server.owner).trim().toLowerCase() !== String(syncEmail ?? "").trim().toLowerCase();

/**
 * Whether a personal connector may be mounted without a list: its voices mount the server's pin, which the head expands at run time into the tools of the
 * connection of whoever is asking (its owner; nobody else reaches it). Safe on the same terms as `isOpenEnded`: the server asks first for every tool nobody
 * classified (`gateUnclassified`, which the wizards always write) and no voice narrows it by name.
 */
export const isPinnedPersonal = (server, keepOwners, denyOwners) =>
  isPersonalConnector(server) && server.gateUnclassified === true && keepOwners.length === 0 && denyOwners.length === 0;
