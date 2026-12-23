/**
 * TENANT-ONLY (LOR-1704): what the model is shown of an MCP tool, and the digest an approval binds to. Both are read from the tool's
 * schema, description and upstream name alone, and they were worked out again for every tool of a voice before every model call:
 * hundreds of schemas walked, sorted and hashed. They are now worked out once for each distinct tool. The key is all of those inputs,
 * so a refreshed tool list is another key, and which tools an agent may have is still decided in every turn, before this is asked.
 */
import { digestMCPAuthorityValue } from '@librechat/data-schemas';
import type { JsonSchemaType } from '@librechat/agents';
import { resolveJsonSchemaRefs, normalizeJsonSchema, sanitizeGeminiSchema } from '~/mcp/zod';
import { createBoundedMemo } from '~/utils/boundedMemo';

interface Derived {
  /** JSON text, so that each turn gets an object of its own. */
  parameters?: string;
  identity: string;
}

const memo = createBoundedMemo<Derived>(16 * 1024 * 1024);

function derive(
  upstreamName: string,
  rawParameters: JsonSchemaType | undefined,
  description: string | undefined,
  isGoogle: boolean,
): Derived {
  const normalized = normalizeJsonSchema(
    resolveJsonSchemaRefs(rawParameters ?? { type: 'object', properties: {} }),
  );
  const identity = digestMCPAuthorityValue({ upstreamName, parameters: normalized, description });
  if (!rawParameters) {
    return { identity };
  }
  return {
    identity,
    parameters: JSON.stringify(isGoogle ? sanitizeGeminiSchema(normalized) : normalized),
  };
}

export function describeMCPTool({
  upstreamName,
  rawParameters,
  description,
  isGoogle,
}: {
  upstreamName: string;
  rawParameters?: JsonSchemaType;
  description?: string;
  isGoogle: boolean;
}): { parameters?: JsonSchemaType; identity: string } {
  const { parameters, identity } = memo.get(
    JSON.stringify([upstreamName, description ?? null, isGoogle, rawParameters ?? null]),
    () => derive(upstreamName, rawParameters, description, isGoogle),
    (value) => (value.parameters?.length ?? 0) + value.identity.length,
  );
  return {
    identity,
    parameters: parameters == null ? undefined : (JSON.parse(parameters) as JsonSchemaType),
  };
}
