/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What the model is told about an argument a server declares in `fileRefs` (the tenant file's `servers[].fileRefs`, docs/develop/servers/workspace.md,
 * "Handing a file to another tool"): that, besides the value the tool's own schema takes, it takes `{ "workspace_path": "<path>" }`, a file of the
 * voice's workspace folder, whose bytes the head puts in right before the call leaves (`api/server/services/mcpWorkspaceFiles.js`). Without
 * this the catalog says the argument is a string and the tool's input check refuses the object before the head ever sees the call.
 */
import type { JsonSchemaType } from '@librechat/agents';

/** The key a model writes to name a file of its workspace folder where a tool wants the bytes. */
export const WORKSPACE_PATH_KEY = 'workspace_path';

/** One entry of a server's `fileRefs`, as the render writes it. */
export interface FileRefDeclaration {
  tool: string;
  argument: string;
  shape: 'base64';
  sha256?: string;
  mimeType?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The sentence added to an argument's own description: how to name the file, and what the head fills in. */
function noteFor(ref: FileRefDeclaration): string {
  const filled = [
    ref.mimeType != null ? `\`${ref.mimeType}\` (when you give none)` : null,
    ref.sha256 != null ? `\`${ref.sha256}\`` : null,
  ].filter((part): part is string => part != null);
  return (
    `A file of your workspace folder can go here instead: pass {"${WORKSPACE_PATH_KEY}": "<path in your folder>"} and the bytes are put in for you, ` +
    `so never read the file or write its base64 yourself.` +
    (filled.length > 0
      ? ` With it, ${filled.join(' and ')} ${filled.length > 1 ? 'are' : 'is'} filled in for you.`
      : '')
  );
}

/**
 * The tool's input schema with every argument `refs` declares for `toolName` widened to take a workspace path as well. A schema with no such
 * property, or a tool no entry names, is returned as it was (the same object).
 */
export function widenFileRefSchema(
  toolName: string,
  schema: JsonSchemaType,
  refs: readonly FileRefDeclaration[] | undefined,
): JsonSchemaType {
  const mine = (refs ?? []).filter((ref) => ref.tool === toolName);
  const properties = isRecord(schema.properties) ? schema.properties : null;
  if (mine.length === 0 || properties == null) {
    return schema;
  }
  const widened: Record<string, unknown> = { ...properties };
  let changed = false;
  for (const ref of mine) {
    const own = widened[ref.argument];
    if (!isRecord(own)) {
      continue;
    }
    const { description, ...rest } = own;
    widened[ref.argument] = {
      anyOf: [
        rest,
        {
          type: 'object',
          properties: {
            [WORKSPACE_PATH_KEY]: {
              type: 'string',
              description: "The file's path inside your workspace folder, relative, no `..`.",
            },
          },
          required: [WORKSPACE_PATH_KEY],
          additionalProperties: false,
        },
      ],
      description: [typeof description === 'string' ? description : '', noteFor(ref)]
        .filter((part) => part !== '')
        .join(' '),
    };
    changed = true;
  }
  return changed ? ({ ...schema, properties: widened } as JsonSchemaType) : schema;
}
