const { describeApprovalFiles, fileRefsFor, owningAgentId } = require('./mcpWorkspaceFiles');

const D = '_mcp_';
const normalize = (name) => name.replace(/[^a-zA-Z0-9_-]/g, '_');
const FILE_REF = { tool: 'create_drive_file', argument: 'base64_content', shape: 'base64' };
const user = { id: 'u1', email: 'u1@example.com' };
const env = {
  TENANT_WORKSPACE_URL: 'http://127.0.0.1:1',
  WORKSPACE_API_KEY: 'k',
  VERA_IDENTITY_KEY: 'k'.repeat(64),
  TENANT_VOICE_AGENTS: JSON.stringify({
    agent_elia: 'elia',
    agent_lucia: 'lucia',
    agent_lucia_2: 'lucia',
  }),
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
  const NAME = 'create_drive_file_mcp_gws-personal';
  const holder = (id, tools = [NAME]) => ({ id, tools });
  const base = {
    user,
    delimiter: D,
    wholeServerPrefix: 'sys__all__sys_mcp_',
    normalizeServerName: normalize,
    getServerConfigs: servers,
    env,
    agents: [holder('agent_elia')],
  };
  const written = { file_name: 'a.pdf', base64_content: { workspace_path: 'invoices/a.pdf' } };

  it('adds name, type and size to the request that hands a workspace file to a declared tool, and leaves the arguments as written', async () => {
    const seen = [];
    const result = await describeApprovalFiles({
      ...base,
      payload: payloadFor('create_drive_file_mcp_gws-personal', written),
      fetchImpl: async (url) => {
        seen.push(url);
        return answer(200, {
          path: 'invoices/a.pdf',
          name: 'a.pdf',
          type: 'application/pdf',
          size: 307200,
          modifiedAt: '2026-12-15T10:00:00.000Z',
          sha256: 'ab'.repeat(32),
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
        modifiedAt: '2026-12-15T10:00:00.000Z',
        sha256: 'ab'.repeat(32),
      },
    ]);
  });

  it('says why a file cannot be read instead of a size', async () => {
    const result = await describeApprovalFiles({
      ...base,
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
    expect(await describeApprovalFiles({ ...base, payload: plain, fetchImpl })).toBe(plain);
    const other = payloadFor('list_drive_items_mcp_gws-personal', written);
    expect(
      (await describeApprovalFiles({ ...base, payload: other, fetchImpl })).action_requests[0]
        .files,
    ).toBeUndefined();
    const gated = payloadFor('create_drive_file_mcp_gws-personal', written);
    expect(
      await describeApprovalFiles({
        ...base,
        payload: gated,
        fetchImpl,
        getServerConfigs: async () => {
          throw new Error('down');
        },
      }),
    ).toBe(gated);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  describe('whose folder the card looks in', () => {
    const claimsOf = (header) =>
      JSON.parse(Buffer.from(String(header).split('.')[1], 'base64url').toString('utf8'));
    const run = async (agents) => {
      const identities = [];
      const result = await describeApprovalFiles({
        ...base,
        agents,
        payload: payloadFor(NAME, written),
        fetchImpl: async (_url, init) => {
          identities.push(claimsOf(init.headers['x-vera-identity']).voice);
          return answer(200, {
            name: 'a.pdf',
            type: 'application/pdf',
            size: 1,
            sha256: 'cd'.repeat(32),
          });
        },
      });
      return { identities, files: result.action_requests[0].files };
    };

    it("reads the folder of the voice that holds the tool, not the run's first agent", async () => {
      const { identities, files } = await run([holder('agent_elia', []), holder('agent_lucia')]);
      expect(identities).toEqual(['lucia']);
      expect(files[0].sizeBytes).toBe(1);
    });

    it('takes an agent that mounts the whole server, and two agents of one voice, as that voice', async () => {
      const whole = await run([holder('agent_lucia', ['sys__all__sys_mcp_gws-personal'])]);
      expect(whole.identities).toEqual(['lucia']);
      const twins = await run([holder('agent_lucia'), holder('agent_lucia_2')]);
      expect(twins.identities).toEqual(['lucia']);
    });

    it.each([
      ['two voices hold the tool', [holder('agent_elia'), holder('agent_lucia')]],
      ['no agent holds it', [holder('agent_elia', [])]],
      ['only an agent that is no voice holds it', [holder('agent_other')]],
    ])('says the file is not verified, and looks in no folder, when %s', async (_name, agents) => {
      const { identities, files } = await run(agents);
      expect(identities).toEqual([]);
      expect(files).toEqual([
        { argument: 'base64_content', path: 'invoices/a.pdf', unverified: true },
      ]);
    });

    it('owningAgentId is null rather than a guess', () => {
      const keys = new Set();
      expect(owningAgentId({ name: NAME, wholeServerKeys: keys, agents: [], env })).toBeNull();
      expect(
        owningAgentId({ name: NAME, wholeServerKeys: keys, agents: [holder('agent_elia')], env }),
      ).toBe('agent_elia');
    });
  });

  it('names the declarations of one tool only', () => {
    expect(fileRefsFor({ fileRefs: [FILE_REF] }, 'create_drive_file')).toEqual([FILE_REF]);
    expect(fileRefsFor({ fileRefs: [FILE_REF] }, 'list_drive_items')).toBeNull();
    expect(fileRefsFor({}, 'create_drive_file')).toBeNull();
  });
});
