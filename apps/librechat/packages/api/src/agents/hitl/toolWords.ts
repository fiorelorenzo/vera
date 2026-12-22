import { Constants } from 'librechat-data-provider';

/**
 * A rule that asks or refuses also covers the same words written another way: a connector's maker
 * who renames `delete_issue` to `DeleteIssue` must not take the tool out of `delete_*`. A rule that
 * grants is matched only as written. The words of a name are what a case change or any separator
 * divides it into, lower case, joined with `_`; `*` is kept. The renderer of the tenant file does the
 * same (`src/shared/tool-pattern.mjs` of this repository) and one table of cases holds both.
 */
export function toolWords(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9*]+/)
    .filter(Boolean)
    .join('_');
}

/** Anchored glob, the grammar of the SDK's `createToolPolicyHook`. */
export function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + escaped.replace(/\*/g, '.*') + '$');
}

/** Every way a runtime name splits into a tool and its server, one per `_mcp_` in it. */
export function splitToolName(toolName: string): { tool: string; server: string }[] {
  const delimiter = Constants.mcp_delimiter;
  const parts: { tool: string; server: string }[] = [];
  for (
    let index = toolName.indexOf(delimiter, 1);
    index !== -1;
    index = toolName.indexOf(delimiter, index + 1)
  ) {
    parts.push({
      tool: toolName.slice(0, index),
      server: toolName.slice(index + delimiter.length),
    });
  }
  return parts;
}

/**
 * Whether an entry written for one server's tools, `<tool>_mcp_<server>`, covers the runtime name by the words
 * of its tool; the server is matched as written. Only for entries that ask or refuse. An entry with no server
 * is left to the literal match.
 */
export function matchesToolWords(pattern: string, toolName: string): boolean {
  const index = pattern.lastIndexOf(Constants.mcp_delimiter);
  if (index <= 0) {
    return false;
  }
  const tool = globToRegex(toolWords(pattern.slice(0, index)));
  const server = globToRegex(pattern.slice(index + Constants.mcp_delimiter.length));
  return splitToolName(toolName).some(
    (part) => server.test(part.server) && tool.test(toolWords(part.tool)),
  );
}
