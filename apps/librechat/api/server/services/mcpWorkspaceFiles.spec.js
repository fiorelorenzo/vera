const {
  attachWorkspaceFiles,
  describeApprovalFiles,
  fileRefsFor,
  owningAgentId,
} = require('./mcpWorkspaceFiles');
const { IDENTITY_ENV } = require('../../test/identity');

const D = '_mcp_';
const normalize = (name) => name.replace(/[^a-zA-Z0-9_-]/g, '_');
const FILE_REF = { tool: 'create_drive_file', argument: 'base64_content', shape: 'base64' };
const user = { id: 'u1', email: 'u1@example.com' };
const env = {
  TENANT_WORKSPACE_URL: 'http://127.0.0.1:1',
  WORKSPACE_API_KEY: 'k',
  ...IDENTITY_ENV,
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

    describe('a call a subagent makes', () => {
      const scope = (agentId) => ({
        agent_id: agentId,
        run_id: 'run_child',
        subagent_type: agentId,
        parent_tool_call_id: 'toolu_parent',
      });
      /** The folder each voice would answer from: a name, a size and a digest of its own. */
      const folders = { elia: 'ee', lucia: 'cc' };
      const askAs = async (agents, subagent) => {
        const identities = [];
        const result = await describeApprovalFiles({
          ...base,
          agents,
          payload: { ...payloadFor(NAME, written), ...(subagent ? { subagent } : {}) },
          fetchImpl: async (_url, init) => {
            const voice = claimsOf(init.headers['x-vera-identity']).voice;
            identities.push(voice);
            return answer(200, {
              name: `${voice}-a.pdf`,
              type: 'application/pdf',
              size: voice === 'lucia' ? 4096 : 7,
              sha256: folders[voice].repeat(32),
            });
          },
        });
        return { identities, files: result.action_requests[0].files };
      };

      it("names the file of the subagent's voice, where the agents that hold the tool are not one voice", async () => {
        /** The parent chat voice holds the tool as well as the voice that makes the call. */
        const agents = [holder('agent_elia'), holder('agent_lucia')];
        const old = await askAs(agents);
        expect(old.identities).toEqual([]);
        expect(old.files).toEqual([
          { argument: 'base64_content', path: 'invoices/a.pdf', unverified: true },
        ]);
        const { identities, files } = await askAs(agents, scope('agent_lucia'));
        expect(identities).toEqual(['lucia']);
        expect(files).toEqual([
          expect.objectContaining({
            argument: 'base64_content',
            path: 'invoices/a.pdf',
            name: 'lucia-a.pdf',
            sizeBytes: 4096,
            sha256: 'cc'.repeat(32),
          }),
        ]);
      });

      it("reads the subagent's voice, never the parent's, when only the parent is among the agents that hold the tool", async () => {
        const agents = [holder('agent_elia')];
        const old = await askAs(agents);
        expect(old.identities).toEqual(['elia']);
        expect(old.files[0].sha256).toBe('ee'.repeat(32));
        const { identities, files } = await askAs(agents, scope('agent_lucia'));
        expect(identities).toEqual(['lucia']);
        expect(files[0].sha256).toBe('cc'.repeat(32));
      });

      it('says the file is not verified, and looks in no folder, for a subagent that is no voice', async () => {
        const { identities, files } = await askAs([holder('agent_elia')], scope('agent_other'));
        expect(identities).toEqual([]);
        expect(files).toEqual([
          { argument: 'base64_content', path: 'invoices/a.pdf', unverified: true },
        ]);
      });

      it('sends the bytes of the folder the card showed: the same voice, held to the same digest', async () => {
        const bytes = Buffer.from('lucia invoice');
        const digest = require('crypto').createHash('sha256').update(bytes).digest('hex');
        const voices = [];
        const fetchImpl = async (_url, init) => {
          voices.push(claimsOf(init.headers['x-vera-identity']).voice);
          return {
            ok: true,
            status: 200,
            headers: new Map([['content-length', String(bytes.length)]]),
            arrayBuffer: async () => bytes,
          };
        };
        const send = (sha256) =>
          attachWorkspaceFiles({
            toolArguments: written,
            refs: [FILE_REF],
            user,
            agentId: 'agent_lucia',
            expected: [
              { argument: 'base64_content', path: 'invoices/a.pdf', sha256, source: 'card' },
            ],
            env,
            fetchImpl,
          });
        expect((await send(digest)).base64_content).toBe(bytes.toString('base64'));
        expect(voices).toEqual(['lucia']);
        await expect(send('00'.repeat(32))).rejects.toThrow(/changed after the approval card/);
      });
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

describe('a workspace reference the model wrote as a JSON string', () => {
  const refs = [{ ...FILE_REF, sha256: 'base64_sha256', mimeType: 'content_mime_type' }];
  const bytes = Buffer.from('%PDF-1.4 invoice');
  const file = {
    ok: true,
    status: 200,
    headers: new Map([
      ['content-length', String(bytes.length)],
      ['content-type', 'application/pdf'],
    ]),
    arrayBuffer: async () => bytes,
  };
  const attach = (toolArguments, fetchImpl) =>
    attachWorkspaceFiles({ toolArguments, refs, user, agentId: 'agent_elia', env, fetchImpl });
  const asObject = { file_name: 'a.pdf', base64_content: { workspace_path: 'invoices/a.pdf' } };

  it('is resolved exactly like the object it spells', async () => {
    const fetched = [];
    const fetchImpl = async (url) => {
      fetched.push(url);
      return file;
    };
    const fromObject = await attach(asObject, fetchImpl);
    const fromString = await attach(
      { file_name: 'a.pdf', base64_content: '{"workspace_path": "invoices/a.pdf"}' },
      fetchImpl,
    );
    expect(fromString).toEqual(fromObject);
    expect(fromString.base64_content).toBe(bytes.toString('base64'));
    expect(fromString.content_mime_type).toBe('application/pdf');
    expect(fromString.base64_sha256).toHaveLength(64);
    expect(fetched).toEqual(new Array(2).fill('http://127.0.0.1:1/v1/file?path=invoices%2Fa.pdf'));
  });

  it('is refused like the object form when the path is not a path', async () => {
    await expect(
      attach({ base64_content: '{"workspace_path": 5}' }, async () => file),
    ).rejects.toThrow(/workspace_path must be the path of a file/);
  });

  it('leaves a real base64 value, and any other string, untouched and fetches nothing', async () => {
    const fetchImpl = jest.fn();
    for (const value of [
      Buffer.from('%PDF-1.4 invoice').toString('base64'),
      'plain text',
      '{not json',
      '{"title": "a note"}',
      ' {"workspace_path": "invoices/a.pdf"}',
      '["workspace_path"]',
      '{"workspace_path": "invoices/a.pdf"} and more',
    ]) {
      const toolArguments = { file_name: 'a.pdf', base64_content: value };
      expect(await attach(toolArguments, fetchImpl)).toBe(toolArguments);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('leaves a JSON string with anything beside the path untouched', async () => {
    const fetchImpl = jest.fn();
    for (const value of [
      '{"workspace_path": "invoices/a.pdf", "mime_type": "application/pdf"}',
      '{"workspace_path": "invoices/a.pdf", "workspace_path_2": "b"}',
    ]) {
      const toolArguments = { file_name: 'a.pdf', base64_content: value };
      expect(await attach(toolArguments, fetchImpl)).toBe(toolArguments);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('is named on the approval card like the object it spells', async () => {
    const stat = {
      path: 'invoices/a.pdf',
      name: 'a.pdf',
      type: 'application/pdf',
      size: 16,
      modifiedAt: '2026-12-15T10:00:00.000Z',
      sha256: 'cd'.repeat(32),
    };
    const written = { file_name: 'a.pdf', base64_content: '{"workspace_path": "invoices/a.pdf"}' };
    const result = await describeApprovalFiles({
      payload: payloadFor('create_drive_file_mcp_gws-personal', written),
      user,
      delimiter: D,
      wholeServerPrefix: 'sys__all__sys_mcp_',
      normalizeServerName: normalize,
      getServerConfigs: async () => ({ 'gws-personal': { fileRefs: [FILE_REF] } }),
      env,
      agents: [{ id: 'agent_elia', tools: ['create_drive_file_mcp_gws-personal'] }],
      fetchImpl: async () => answer(200, stat),
    });
    expect(result.action_requests[0].arguments).toBe(written);
    expect(result.action_requests[0].files).toEqual([
      expect.objectContaining({
        argument: 'base64_content',
        path: 'invoices/a.pdf',
        sizeBytes: 16,
      }),
    ]);
  });
});
