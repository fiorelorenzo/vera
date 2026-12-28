/**
 * TENANT-ONLY (LOR-1704). A scheduled run does not wait on somebody else's server: one that does not answer is left out of the run, unless
 * the schedule was made for it. These are the judgements the preflight makes of a server that failed its probe; the agent sync makes the
 * same ones of the servers it lists (`src/cli/lib/outside-servers.mjs`).
 */
import type { ParsedServerConfig } from '../mcp/types';
import { extractSSEErrorMessage } from '../mcp/errors';

/**
 * Whether somebody else runs the server: reached by address, neither on this machine, nor in a container of the installation, nor on its
 * own domain. A process the installation starts is its own.
 */
export function isOutsideMCPServer(
  config: ParsedServerConfig,
  ownDomain: string | undefined = process.env.DOMAIN_SERVER,
): boolean {
  if (!('url' in config) || typeof config.url !== 'string') return false;
  let host: string;
  let own: string | undefined;
  try {
    host = new URL(config.url).hostname;
    own = ownDomain ? new URL(ownDomain).hostname : undefined;
  } catch {
    return false;
  }
  return !(
    host === '[::1]' ||
    host === 'host.docker.internal' ||
    /^127\./.test(host) ||
    !host.includes('.') ||
    host === own
  );
}

const NETWORK =
  /fetch failed|timed? ?out|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR|socket hang up/i;

/**
 * Whether a failed probe got no answer: the network, a timeout, a 5xx, or a server too busy or too slow to take it (408, 429). Anything
 * else it did say, a refusal of the key included, is an answer, and so is a failure nothing here can read.
 */
export function isUnansweredMCPError(error: unknown): boolean {
  let silent = false;
  const seen = new Set<unknown>();
  for (let at = error; at instanceof Error && !seen.has(at); at = at.cause) {
    seen.add(at);
    const { status, statusCode, code } = at as Error & {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
    };
    const said = [status, statusCode, extractSSEErrorMessage(at).code].find(
      (value): value is number => typeof value === 'number' && value >= 400 && value < 600,
    );
    if (said != null) {
      return said >= 500 || said === 408 || said === 429;
    }
    silent ||=
      at.name === 'TimeoutError' || NETWORK.test(at.message) || NETWORK.test(String(code ?? ''));
  }
  return silent;
}

/** Whether a schedule's own words (its name, its instructions) name the connector, by its name or the title it is shown under. */
export function namesMCPServer(text: string | undefined, server: string, title?: string): boolean {
  if (!text) return false;
  return [server, server.replace(/[-_]+/g, ' '), title].some(
    (name) =>
      name != null &&
      name !== '' &&
      new RegExp(
        `(^|[^\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`,
        'iu',
      ).test(text),
  );
}
