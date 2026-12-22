// The tools of a catalog connector that only read, where the catalog entry and the loader of a tenant file both need them
// (`services/settings/connector-catalog/entries.mjs`, `tenant.mjs`).

export const LINEAR_URL = "https://mcp.linear.app/mcp";

/** What the entry listed while the server's tools were named `get_issue`, `list_issues`. A server may still list those. */
export const LINEAR_FORMER_READ_TOOLS = Object.freeze(["get_*", "list_*", "search_documentation", "extract_images"]);

/** The former names, and the ones the server lists now (`GetCurrentUser`, `ListIssues`, `RetrieveEntities`, ...). */
export const LINEAR_READ_TOOLS = Object.freeze([
  ...LINEAR_FORMER_READ_TOOLS,
  "Get*",
  "List*",
  "Search*",
  "Retrieve*",
  "Aggregate*",
  "Query*Activity",
  "ReadFile",
  "ReadSkillGuide",
  "DescribeEntityTypes",
  "ExtractImages",
  "CheckTriageResponsibility",
]);

const sameSet = (a, b) => a.length === b.length && b.every((each) => a.includes(each));

/**
 * A connector added from the catalog carries the entry's read tools as they were that day. One still classified exactly so (everything else
 * asks, nothing changed by hand) reads as the entry does now; the file is not rewritten. Any other server is returned as it is.
 */
export function followCatalogReads(server) {
  return server.transport?.url === LINEAR_URL && server.gateUnclassified === true && sameSet(server.readTools, LINEAR_FORMER_READ_TOOLS)
    ? { ...server, readTools: [...LINEAR_READ_TOOLS] }
    : server;
}
