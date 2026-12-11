// A dispatched worker's way into its person's memory archive (LOR-638). The run gets a token from the memory gate, bound to the bank of
// the person who dispatched it and to the tags its writes carry, and never the real Hindsight key. Pure over its arguments, so a test
// reads it without a tenant on disk or a run.
import { bankFor, personalServer } from "@assistant/core/memory-bank.mjs";
import { agentChannelOrigin } from "@assistant/core/agent-sockets.mjs";
import { defaultRunsDir, issueRunToken, revokeRunTokens } from "@assistant/memory/run-tokens.mjs";

/** A run's token outlives the run only until it is revoked; this is the cap for one the end of which nobody records. */
export const RUN_TOKEN_TTL_MS = 24 * 60 * 60_000;

/**
 * The gate's origin as a worker reaches it: `127.0.0.1:8333` on a devbox, where the worker runs beside the gate, and the same address in a compose install's agent
 * container, where it is the forwarder that container starts to the gate's socket (`packages/harness-local/agent-entry.mjs`), since the container has no route to the host.
 */
export const gateOrigin = () => agentChannelOrigin("memory");

/** `project:<repo name lowercased>` for a run in a repository, with what a tag may not hold turned into a hyphen. Null for a run with no repository. */
export function projectTag(repoName) {
  const slug = String(repoName ?? "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "");
  return slug ? `project:${slug}` : null;
}

/** Whether this tenant gives its workers an archive: the memory feature on and a personal memory server declared. */
export const hasPersonalMemory = (tenant) => Boolean(tenant?.features?.memory) && personalServer(tenant) !== null;

/** Whether a run is given memory: the tenant has an archive for workers and its coding-agent settings (`dispatch.agent.memory`, Settings) do not turn it off. */
export const runsHaveMemory = (tenant) => hasPersonalMemory(tenant) && tenant.dispatch?.agent?.memory?.enabled !== false;

/**
 * The run's memory, or null when the tenant has none for workers or its coding-agent settings turn it off. `record` is the run's record: `userId` is the person who dispatched it
 * (none: the owner's, as for every record) and `ownerRun` says whether that person is the owner.
 * @returns {{ bank: string, token: string, origin: string, url: string, tags: string[] } | null}
 */
export function issueRunMemory({ tenant, record, identifier, ttlMs = RUN_TOKEN_TTL_MS, runsDir = defaultRunsDir(tenant.id), now }) {
  if (!runsHaveMemory(tenant)) return null;
  const isOwner = record.userId ? record.ownerRun === true : true;
  const bank = bankFor(tenant, { userId: record.userId, isOwner });
  const tag = record.kind === "research" ? null : projectTag(record.repoName);
  const tags = tag ? [tag] : [];
  const token = issueRunToken({ runsDir, runId: identifier, bank, tags, ttlMs, ...(now === undefined ? {} : { now }) });
  const origin = gateOrigin();
  return { bank, token, origin, url: `${origin}/mcp/${bank}/`, tags };
}

/** Removes every token of the run. */
export const revokeRunMemory = ({ tenantId, identifier, runsDir = defaultRunsDir(tenantId) }) => revokeRunTokens({ runsDir, runId: identifier });

/**
 * What the run's omp is given of its memory: omp has its own memory backend, which the staged `config.yml` points at the gate (`ompConfigOf`, `omp-config.mjs`), so the run gets the connection
 * (the gate's origin, the run's token and the person's bank) and no MCP server.
 * @returns {{ url: string, token: string, bank: string } | null}
 */
export const memoryStage = (memory) => (memory ? { url: memory.origin, token: memory.token, bank: memory.bank } : null);
