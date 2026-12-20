// The dispatch service is gone and so are its assignment tools; a tenant file that still names one fails to load (`retired-fields.mjs`, `ASSIGNMENT_TOOLS_RETIRED`).
// The dispatch service is gone, so the `dispatch` server of a tenant file has nothing behind it (the handoff tools it once answered are the escalation server's).
// The file keeps loading as written, with the server where it is (Settings addresses `servers[index]` of the file, so nothing may be taken out of the list); everything that reads the list to
// mount, sync or probe a server leaves it out (`liveServers`), so the head is never pointed at an address nobody serves. A tool key of a voice that names it stays in `eager`: a key is
// intersected with what the voice mounts (`sync-agents.mjs`), so it is eager on nothing. Removing this, with the tools above, is a later card.

/** The servers of the install the product no longer runs. */
export const RETIRED_SERVERS = Object.freeze(["dispatch"]);
export const isRetiredServer = (server) => RETIRED_SERVERS.includes(server?.name);
/** The tenant's servers that something is behind. */
export const liveServers = (tenant) => (tenant.servers ?? []).filter((server) => !isRetiredServer(server));
