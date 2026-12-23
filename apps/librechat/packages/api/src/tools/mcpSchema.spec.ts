/**
 * What a voice's MCP tools look like to the model is worked out once per distinct tool and kept (LOR-1704). These specs hold what
 * must not be kept: a refreshed tool list, a grant taken away and an edited agent all show in the very next turn.
 */
import { digestMCPAuthorityValue } from '@librechat/data-schemas';
import type { LoadToolDefinitionsDeps } from './definitions';
import { loadToolDefinitions } from './definitions';
import { getToolApprovalIdentity } from './approval';

const SEARCH = 'search_mcp_notes';
const DELETE = 'delete_mcp_notes';

const serverTools = (description = 'Search notes', field = 'query') => ({
  [SEARCH]: {
    type: 'function' as const,
    function: {
      name: SEARCH,
      description,
      parameters: { type: 'object' as const, properties: { [field]: { type: 'string' as const } } },
    },
  },
  [DELETE]: {
    type: 'function' as const,
    function: { name: DELETE, description: 'Delete a note' },
  },
});

async function turn(tools: string[], served: ReturnType<typeof serverTools> | null) {
  const deps: LoadToolDefinitionsDeps = {
    isBuiltInTool: () => false,
    getOrFetchMCPServerTools: async () => served,
    getActionToolDefinitions: async () => [],
  };
  const result = await loadToolDefinitions({ userId: 'user-1', agentId: 'agent-1', tools }, deps);
  return new Map(result.toolDefinitions.map((def) => [def.name, def]));
}

describe('the converted tools of an MCP server', () => {
  it('shows and binds a refreshed tool list in the next turn', async () => {
    const before = (await turn([SEARCH], serverTools())).get(SEARCH)!;
    const after = (await turn([SEARCH], serverTools('Search notes', 'text'))).get(SEARCH)!;
    const reworded = (await turn([SEARCH], serverTools('Search every note'))).get(SEARCH)!;

    expect(Object.keys(before.parameters?.properties ?? {})).toEqual(['query']);
    expect(Object.keys(after.parameters?.properties ?? {})).toEqual(['text']);
    expect(reworded.description).toBe('Search every note');
    expect(getToolApprovalIdentity(after)).not.toBe(getToolApprovalIdentity(before));
    expect(getToolApprovalIdentity(reworded)).not.toBe(getToolApprovalIdentity(before));
  });

  it('keeps the identity an approval was bound to, with and without a schema', async () => {
    for (let pass = 0; pass < 2; pass++) {
      const defs = await turn([SEARCH, DELETE], serverTools());
      expect(getToolApprovalIdentity(defs.get(SEARCH)!)).toBe(
        digestMCPAuthorityValue({
          upstreamName: 'search',
          parameters: { type: 'object', properties: { query: { type: 'string' } } },
          description: 'Search notes',
        }),
      );
      expect(defs.get(DELETE)!.parameters).toBeUndefined();
      expect(getToolApprovalIdentity(defs.get(DELETE)!)).toBe(
        digestMCPAuthorityValue({
          upstreamName: 'delete',
          parameters: { type: 'object', properties: {} },
          description: 'Delete a note',
        }),
      );
    }
  });

  it('offers nothing of a server whose grant is gone, however warm the memo', async () => {
    await turn([SEARCH, DELETE], serverTools());

    expect([...(await turn([SEARCH, DELETE], null)).keys()]).toEqual([]);
  });

  it('offers only what an edited agent still lists', async () => {
    await turn([SEARCH, DELETE], serverTools());

    expect([...(await turn([DELETE], serverTools())).keys()]).toEqual([DELETE]);
  });

  it('gives every turn a schema of its own', async () => {
    const first = (await turn([SEARCH], serverTools())).get(SEARCH)!;
    delete first.parameters!.properties!.query;

    const second = (await turn([SEARCH], serverTools())).get(SEARCH)!;
    expect(Object.keys(second.parameters?.properties ?? {})).toEqual(['query']);
  });
});
