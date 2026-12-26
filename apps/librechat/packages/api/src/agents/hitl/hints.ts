import { Constants, normalizeServerName } from 'librechat-data-provider';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { splitToolName } from './toolWords';

/**
 * What each connected server's own annotations say of its tools, as its latest `tools/list` had them (written by
 * `mcp/connection.ts`). `toolApproval.hints` names the servers whose word is believed, each at its address, so a server of the
 * same name somewhere else is not. A tool not listed since this process started is not known, and asks.
 */
const readOnly = new Map<string, Set<string>>();

interface ListedTool {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

const keyOf = (server: string, url: string) => `${normalizeServerName(server)}\n${url}`;

export function recordToolHints(
  server: string,
  url: string | undefined,
  tools: readonly ListedTool[],
): void {
  if (!url) {
    return;
  }
  const key = keyOf(server, url);
  const names = readOnly.get(key) ?? new Set<string>();
  readOnly.set(key, names);
  for (const { name, annotations } of tools) {
    if (annotations?.readOnlyHint === true && annotations.destructiveHint !== true) {
      names.add(name);
    } else {
      names.delete(name);
    }
  }
}

/** Whether a tool runs because its own server, one the policy believes, declares that it only reads. */
export function isHintedRead(policy: TToolApprovalPolicy | undefined, toolName: string): boolean {
  const hints = policy?.hints;
  if (!hints || !toolName.includes(Constants.mcp_delimiter) || hints.except?.includes(toolName)) {
    return false;
  }
  return splitToolName(toolName).some(({ tool, server }) =>
    Object.entries(hints.servers).some(([name, url]) => {
      if (normalizeServerName(name) !== server) {
        return false;
      }
      const names = readOnly.get(keyOf(name, url));
      /* The head drops the server's own name in front of a tool's (`<server>_get` is `get`). */
      return names?.has(tool) === true || names?.has(`${server}_${tool}`) === true;
    }),
  );
}
