import { readFileSync, statSync } from 'fs';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import { globToRegex, splitToolName, toolWords } from './toolWords';

/**
 * The tools of a connector that nobody has looked at yet ask. The installation compares the rules of each server
 * with the tools it lists (`src/shared/tool-watch.mjs`, at each sync and self check) and writes what it saw to the
 * file `toolApproval.watch` names: per server, the names known when somebody last looked, the reads it accepted by
 * itself, the rules, and whether a rule that asks has stopped matching anything (`hold`). A tool no rule names asks when it
 * is new since then, or, with `hold`, whatever it is. A renamed or added tool is covered at its first call, before
 * any check has seen it. A server the file does not name, and a head with no file, changes nothing.
 */
interface WatchedServer {
  known: Set<string>;
  hinted: Set<string>;
  reads: Set<string>;
  hold: boolean;
  ask: RegExp[];
  read: RegExp[];
}

interface WatchFileServer {
  known?: string[];
  hinted?: string[];
  reads?: string[];
  hold?: boolean;
  classified?: { ask?: string[]; read?: string[] };
}

const cache = new Map<string, { stamp: string; servers: Map<string, WatchedServer> }>();

function parseServers(text: string): Map<string, WatchedServer> {
  const data = JSON.parse(text) as { version?: number; servers?: Record<string, WatchFileServer> };
  const servers = new Map<string, WatchedServer>();
  if (data.version !== 1) {
    return servers;
  }
  for (const [name, entry] of Object.entries(data.servers ?? {})) {
    servers.set(name, {
      known: new Set(entry.known ?? []),
      hinted: new Set(entry.hinted ?? []),
      reads: new Set(entry.reads ?? []),
      hold: entry.hold === true,
      ask: (entry.classified?.ask ?? []).map((pattern) => globToRegex(toolWords(pattern))),
      read: (entry.classified?.read ?? []).map(globToRegex),
    });
  }
  return servers;
}

/** The file as it is now, parsed once per change. A file that cannot be read keeps what was last read of it. */
function watchedServers(file: string): Map<string, WatchedServer> | undefined {
  const known = cache.get(file);
  try {
    const { mtimeMs, size } = statSync(file);
    const stamp = `${mtimeMs}:${size}`;
    if (known?.stamp === stamp) {
      return known.servers;
    }
    const servers = parseServers(readFileSync(file, 'utf8'));
    cache.set(file, { stamp, servers });
    return servers;
  } catch {
    return known?.servers;
  }
}

/** A tool's name as the file holds it: its words, without the server's own name in front (the head drops that prefix too). */
function bareName(tool: string, server: string): string {
  const words = toolWords(tool);
  const prefix = `${toolWords(server)}_`;
  return words.startsWith(prefix) ? words.slice(prefix.length) : words;
}

/** Whether this tool already declared that it only reads when somebody last accepted the connector: one that says it since is not. */
export function isAcceptedHint(file: string, server: string, tool: string): boolean {
  return watchedServers(file)?.get(server)?.hinted.has(bareName(tool, server)) === true;
}

/** Whether a call of this tool asks because nobody has looked at it. */
export function toolWatchAsks(policy: TToolApprovalPolicy | undefined, toolName: string): boolean {
  if (!policy?.watch) {
    return false;
  }
  const servers = watchedServers(policy.watch);
  if (servers == null) {
    return false;
  }
  return splitToolName(toolName).some(({ tool, server }) => {
    const watched = servers.get(server);
    if (watched == null) {
      return false;
    }
    const bare = bareName(tool, server);
    if (
      watched.reads.has(bare) ||
      watched.read.some((regex) => regex.test(tool)) ||
      watched.ask.some((regex) => regex.test(toolWords(tool)))
    ) {
      return false;
    }
    return watched.hold || !watched.known.has(bare);
  });
}

/** The `PreToolUse` hook of the watch. It can only tighten: a classified tool is left to the static lists. */
export function createToolWatchHook(
  getPolicy: () => TToolApprovalPolicy | undefined,
): HookCallback<'PreToolUse'> {
  return async (input) =>
    toolWatchAsks(getPolicy(), input.toolName)
      ? {
          decision: 'ask',
          reason:
            `\`${input.toolName}\` is a tool nobody has sorted since this connector changed its tools, ` +
            'so it asks. It has not happened yet: approve to let it through, or reject to stop it.',
        }
      : {};
}
