// The rows a host service's model calls leave in the head's ledger (`POST /api/tenant/usage/jobs`, docs/develop/usage.md): the head prices them like
// any other turn, so the usage page shows memory, learning and web research next to the chats. The service presents a key the head already
// holds (`token`), which says which job it may write. The head answers what the row cost at its own prices, for a job that has a limit of
// money (`repo_research`). A row that cannot be written is said in the log and lost: the call it counts was made, and the job is not
// failed for it.
const HEAD_URL = "http://127.0.0.1:3080";
const TIMEOUT_MS = 10_000;

/** What a provider says a call used, as the ledger's row takes it. */
const tokensOf = (usage) => ({ input: usage?.inputTokens ?? 0, output: usage?.outputTokens ?? 0, cacheRead: usage?.cacheReadTokens ?? 0, cacheWrite: usage?.cacheWriteTokens ?? 0 });

/**
 * @param {object} deps
 * @param {() => string} deps.token - the key this service presents to the head.
 * @param {string} [deps.url] - the head, on the loopback.
 * @param {typeof fetch} [deps.fetch]
 * @param {(event: object) => void} [deps.log]
 * @returns {{ record: (row: { job: "memory" | "skills" | "research", userId?: string | null, projectId?: string, providerId: string, providerKind: string, model: string, accountId?: string | null, ownKey?: true, usage: object }) => Promise<number | null> }}
 *   `userId` is left out where the person is not known: the row is then the installation's, never somebody's by guess. Resolves to the row's cost in US dollars,
 *   or null where it is not known.
 */
export function createJobLedger({ token, url = HEAD_URL, fetch: fetchImpl = globalThis.fetch, log = () => {} }) {
  return {
    async record({ usage, ...row }) {
      const tokens = tokensOf(usage);
      if (!tokens.input && !tokens.output && !tokens.cacheRead && !tokens.cacheWrite) return 0;
      try {
        const response = await fetchImpl(`${url}/api/tenant/usage/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token()}` },
          body: JSON.stringify({ ...row, userId: row.userId ?? undefined, usage: tokens }),
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) {
          log({ level: "warn", msg: "the head refused a ledger row", job: row.job, status: response.status });
          return null;
        }
        const cost = (await response.json().catch(() => null))?.costUsd;
        return typeof cost === "number" && cost >= 0 ? cost : null;
      } catch (err) {
        log({ level: "warn", msg: "the head could not be given a ledger row", job: row.job, error: String(err?.message ?? err).slice(0, 200) });
        return null;
      }
    },
  };
}
