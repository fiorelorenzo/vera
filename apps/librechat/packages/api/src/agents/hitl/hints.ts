import { Constants, normalizeServerName } from 'librechat-data-provider';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { globToRegex, splitToolName } from './toolWords';
import { isAcceptedHint } from './watch';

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

/** Whether the server at `url` declared, in the last list this process had of it, that `tool` only reads. */
export function declaresReadOnly(server: string, url: string | undefined, tool: string): boolean {
  return url != null && readOnly.get(keyOf(server, url))?.has(tool) === true;
}

/** Whether a tool runs because its own server, one the policy believes, declares that it only reads. */
export function isHintedRead(policy: TToolApprovalPolicy | undefined, toolName: string): boolean {
  const hints = policy?.chat?.hints;
  if (!hints || !toolName.includes(Constants.mcp_delimiter)) {
    return false;
  }
  const except = (hints.except ?? []).map(globToRegex);
  return splitToolName(toolName).some(({ tool, server }) =>
    Object.entries(hints.servers).some(([name, url]) => {
      if (normalizeServerName(name) !== server) {
        return false;
      }
      /* The head drops the server's own name in front of a tool's (`<server>_get` is `get`): both forms are one tool. */
      const forms = [tool, `${server}_${tool}`];
      const excepted = forms.some((form) =>
        except.some((regex) => regex.test(`${form}${Constants.mcp_delimiter}${server}`)),
      );
      const names = readOnly.get(keyOf(name, url));
      return (
        !excepted &&
        forms.some((form) => names?.has(form) === true) &&
        isAcceptedHint(hints.watch, name, tool)
      );
    }),
  );
}
