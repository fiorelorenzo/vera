/**
 * TENANT-ONLY: connectors this head took while it was running. A turn that started before one was added holds rules that
 * say nothing of it, so a call of one of its tools asks: rules are read with the turn, the connectors are the process's.
 */
import { Constants, normalizeServerName } from 'librechat-data-provider';

const late = new Set<string>();

/** Called before the configuration that names them is published. */
export function noteLateServers(names: readonly string[]): void {
  for (const name of names) {
    late.add(name);
  }
}

/**
 * For a run whose configuration named the connectors `known`: whether a tool is of one added since, and then the answer
 * that asks for it, in place of the policy's unless that one refuses.
 */
export function lateServerAsk(
  known: object | null | undefined,
): (toolName: string) => { decision: 'ask'; reason: string } | undefined {
  const held = new Set(Object.keys(known ?? {}));
  return (toolName) => {
    for (const name of late) {
      const suffix = `${Constants.mcp_delimiter}${normalizeServerName(name)}`;
      if (!held.has(name) && toolName.endsWith(suffix)) {
        return { decision: 'ask', reason: 'This connector was added after this answer started.' };
      }
    }
    return undefined;
  };
}
