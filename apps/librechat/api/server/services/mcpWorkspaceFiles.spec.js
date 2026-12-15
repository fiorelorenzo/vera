const { describeApprovalFiles, fileRefsFor } = require('./mcpWorkspaceFiles');

const D = '_mcp_';
const normalize = (name) => name.replace(/[^a-zA-Z0-9_-]/g, '_');
const FILE_REF = { tool: 'create_drive_file', argument: 'base64_content', shape: 'base64' };
const user = { id: 'u1', email: 'u1@example.com' };
const env = {
  TENANT_WORKSPACE_URL: 'http://127.0.0.1:1',
  WORKSPACE_API_KEY: 'k',
  VERA_IDENTITY_KEY: 'k'.repeat(64),
  TENANT_VOICE_AGENTS: JSON.stringify({ agent_elia: 'elia' }),
};

const payloadFor = (name, args) => ({
  type: 'tool_approval',
  action_requests: [{ name, tool_call_id: 'c1', arguments: args }],
  review_configs: [],
});

const answer = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Map(),
  json: async () => body,
});

describe('the files an approval card names', () => {
  const servers = async () => ({ 'gws-personal': { fileRefs: [FILE_REF] }, other: {} });
  const base = {
    user,
    delimiter: D,
    normalizeServerName: normalize,
    getServerConfigs: servers,
    env,
  };
  const written = { file_name: 'a.pdf', base64_content: { workspace_path: 'invoices/a.pdf' } };

  it('adds name, type and size to the request that hands a workspace file to a declared tool, and leaves the arguments as written', async () => {
    const seen = [];
    const result = await describeApprovalFiles({
      ...base,
      agentId: 'agent_elia',
      payload: payloadFor('create_drive_file_mcp_gws-personal', written),
      fetchImpl: async (url) => {
        seen.push(url);
        return answer(200, {
          path: 'invoices/a.pdf',
          name: 'a.pdf',
          type: 'application/pdf',
          size: 307200,
        });
      },
    });
    expect(seen).toEqual(['http://127.0.0.1:1/v1/file/stat?path=invoices%2Fa.pdf']);
    expect(result.action_requests[0].arguments).toBe(written);
    expect(result.action_requests[0].files).toEqual([
      {
        argument: 'base64_content',
        path: 'invoices/a.pdf',
        name: 'a.pdf',
        type: 'application/pdf',
        sizeBytes: 307200,
      },
    ]);
  });

  it('says why a file cannot be read instead of a size', async () => {
    const result = await describeApprovalFiles({
      ...base,
      agentId: 'agent_elia',
      payload: payloadFor('create_drive_file_mcp_gws-personal', written),
      fetchImpl: async () => answer(404, { error: 'not found' }),
    });
    expect(result.action_requests[0].files).toEqual([
      expect.objectContaining({
        argument: 'base64_content',
        path: 'invoices/a.pdf',
        error: expect.stringMatching(/not in your workspace folder/),
      }),
    ]);
    expect(result.action_requests[0].files[0].sizeBytes).toBeUndefined();
  });

  it('returns the payload as it was for a call with no workspace path, another tool, or a registry that fails', async () => {
    const fetchImpl = jest.fn();
    const plain = payloadFor('create_drive_file_mcp_gws-personal', {
      file_name: 'a',
      base64_content: 'QUJD',
    });
    expect(
      await describeApprovalFiles({ ...base, agentId: 'agent_elia', payload: plain, fetchImpl }),
    ).toBe(plain);
    const other = payloadFor('list_drive_items_mcp_gws-personal', written);
    expect(
      (await describeApprovalFiles({ ...base, agentId: 'agent_elia', payload: other, fetchImpl }))
        .action_requests[0].files,
    ).toBeUndefined();
    const gated = payloadFor('create_drive_file_mcp_gws-personal', written);
    expect(
      await describeApprovalFiles({
        ...base,
        agentId: 'agent_elia',
        payload: gated,
        fetchImpl,
        getServerConfigs: async () => {
          throw new Error('down');
        },
      }),
    ).toBe(gated);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('names the declarations of one tool only', () => {
    expect(fileRefsFor({ fileRefs: [FILE_REF] }, 'create_drive_file')).toEqual([FILE_REF]);
    expect(fileRefsFor({ fileRefs: [FILE_REF] }, 'list_drive_items')).toBeNull();
    expect(fileRefsFor({}, 'create_drive_file')).toBeNull();
  });
});
