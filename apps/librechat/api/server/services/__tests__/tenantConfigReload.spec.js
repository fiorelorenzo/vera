const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const yaml = require('js-yaml');
const { remember, reload: take, refusal } = require('../tenantConfigReload');

const BASE = {
  version: '1.3.15',
  interface: { modelSelect: true },
  mcpSettings: { allowedAddresses: ['127.0.0.1:1'] },
  mcpServers: { calendar: { type: 'streamable-http', url: 'https://c.example.test/mcp' } },
  endpoints: {
    agents: {
      toolApproval: {
        enabled: true,
        ask: ['delete_mcp_calendar'],
        questions: { templates: [{ tool: 'a' }] },
      },
    },
  },
  modelSpecs: { list: [{ name: 'main', label: 'Vera' }] },
};
/** Not `structuredClone`: under jest its objects are of another realm, which `isDeepStrictEqual` tells apart. */
const copy = (value) => JSON.parse(JSON.stringify(value));
const added = () => {
  const next = copy(BASE);
  next.mcpServers.notes = { type: 'streamable-http', url: 'http://127.0.0.1:2/mcp' };
  next.mcpSettings.allowedAddresses.push('127.0.0.1:2');
  next.endpoints.agents.toolApproval.ask.push('write_mcp_notes');
  next.endpoints.agents.toolApproval.questions.templates.push({ tool: 'b', server: 'notes' });
  next.modelSpecs.list.push({ name: 'helper', label: 'Helper' });
  return next;
};

describe('what a running head can take', () => {
  const change = (edit) => {
    const next = copy(BASE);
    edit(next);
    return refusal(BASE, next);
  };

  it('takes connectors added with their rules, and voices added or reworded', () => {
    expect(refusal(BASE, added())).toBeNull();
    expect(change((c) => (c.modelSpecs.list[0].label = 'Renamed'))).toBeNull();
  });

  it('takes nothing that removes a connector or a rule, or changes what is read once', () => {
    expect(change((c) => delete c.mcpServers.calendar)).toMatch(/calendar/);
    expect(change((c) => (c.mcpServers.calendar.url = 'https://other.test/mcp'))).toMatch(
      /calendar/,
    );
    expect(change((c) => (c.endpoints.agents.toolApproval.ask = []))).toMatch(/rule/);
    expect(change((c) => (c.endpoints.agents.toolApproval.enabled = false))).toMatch(/rule/);
    expect(change((c) => (c.endpoints.agents.toolApproval.allow = ['*']))).toMatch(/rule/);
    expect(change((c) => (c.interface.modelSelect = false))).toMatch(/once/);
    expect(change((c) => (c.endpoints.agents.recursionLimit = 9))).toMatch(/agent/);
    expect(change((c) => (c.mcpSettings.apps = true))).toMatch(/connector settings/);
  });
});

describe('taking it', () => {
  let dir;
  const saved = process.env.CONFIG_PATH;
  const put = (value) =>
    writeFileSync(process.env.CONFIG_PATH, typeof value === 'string' ? value : yaml.dump(value));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tenant-config-'));
    process.env.CONFIG_PATH = join(dir, 'librechat.yaml');
    put(BASE);
    remember();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) {
      delete process.env.CONFIG_PATH;
    } else {
      process.env.CONFIG_PATH = saved;
    }
  });

  /** Asks for the file as it is, with its digest, as the host does. */
  const reload = (deps) =>
    take(createHash('sha256').update(readFileSync(process.env.CONFIG_PATH)).digest('hex'), deps);

  const parts = (loaded = { ok: true }, cleared = true) => {
    const calls = [];
    const drops = [];
    const registry = {
      setYamlServerOptions: () => calls.push('options'),
      addServer: async (name) => calls.push(`add ${name}`),
      addServerStub: async (name) => calls.push(`stub ${name}`),
      getAllServerConfigs: async () => ({ notes: { toolFunctions: { write: {} } } }),
      inspectServerUpdate: async () => ({ toolFunctions: { write: {} } }),
      commitServerUpdate: async (name) => calls.push(`update ${name}`),
    };
    return {
      calls,
      drops,
      registry,
      dropStaleTeamConnectors: async (servers, late) =>
        drops.push({ servers: Object.keys(servers), added: late, before: [...calls] }),
      loadCustomConfig: async () => {
        if (loaded === 'invalid') {
          throw new Error('does not validate');
        }
      },
      reloadConfigCaches: async () => (calls.push('publish'), { cleared, loaded }),
      getAppConfig: async () => ({ mcpConfig: added().mcpServers, availableTools: {} }),
      getMCPServersRegistry: () => registry,
      getMCPManager: () => ({
        getAppToolFunctions: async () => ({}),
        connectAppServers: async () => calls.push('connect'),
      }),
      mergeAppTools: async () => calls.push('tools'),
      noteLateServers: (names) => calls.push(`late ${names}`),
    };
  };

  it('publishes the rules before the new connector can be reached', async () => {
    put(added());
    const deps = parts();
    await expect(reload(deps)).resolves.toEqual({ applied: true, added: ['notes'] });
    expect(deps.calls).toEqual([
      'late notes',
      'publish',
      'tools',
      'options',
      'add notes',
      'tools',
      'connect',
    ]);
    await expect(reload(deps)).resolves.toEqual({ applied: true, added: [] });
  });

  it('takes back what teams had of a gone connector before a new one of that name is published', async () => {
    put(added());
    const deps = parts();
    await reload(deps);
    expect(deps.drops).toEqual([
      { servers: Object.keys(added().mcpServers), added: ['notes'], before: ['late notes'] },
    ]);
  });

  it('judges nothing given on a file it does not take', async () => {
    for (const [file, deps] of [
      ['mcpServers: [', parts()],
      [added(), parts('invalid')],
      [{ ...BASE, interface: { modelSelect: false } }, parts()],
    ]) {
      put(file);
      await reload(deps);
      expect(deps.drops).toEqual([]);
    }
  });

  it('keeps the one it has when the file does not load, and says it is invalid', async () => {
    put('mcpServers: [');
    await expect(reload(parts())).resolves.toMatchObject({ applied: false, invalid: true });
    put(added());
    const refused = parts({ ok: false });
    await expect(reload(refused)).resolves.toMatchObject({ applied: false, invalid: true });
    expect(refused.calls).toEqual(['late notes', 'publish']);
    /* Still compared with what it runs on, so a good file is taken afterwards. */
    await expect(reload(parts())).resolves.toEqual({ applied: true, added: ['notes'] });
  });

  it('calls a file that does not validate invalid before it judges what changed, and restarts for a cache left behind', async () => {
    put({ ...BASE, mcpServers: {} });
    await expect(reload(parts('invalid'))).resolves.toMatchObject({
      applied: false,
      invalid: true,
    });
    put(added());
    const stale = await reload(parts({ ok: true }, false));
    expect(stale).toMatchObject({ applied: false });
    expect(stale.invalid).toBeUndefined();
    await expect(take('another', parts())).resolves.toMatchObject({ applied: false });
  });

  it('does not call taken a file that changed while it was being taken', async () => {
    put(added());
    const deps = parts();
    const publish = deps.reloadConfigCaches;
    deps.reloadConfigCaches = async () => {
      put(BASE);
      return publish();
    };
    await expect(reload(deps)).resolves.toMatchObject({ applied: false });
    expect(deps.calls).not.toContain('add notes');
  });

  it('asks a local connector again after a restart of its service, and keeps what changed', async () => {
    put(added());
    await reload(parts());
    const deps = parts();
    await reload(deps);
    expect(deps.calls).toEqual(['tools']);
    deps.registry.inspectServerUpdate = async () => ({
      toolFunctions: { write: {}, erase: {} },
    });
    await reload(deps);
    expect(deps.calls).toContain('update notes');
  });

  it('does not touch anything for a change it refuses', async () => {
    put({ ...BASE, interface: { modelSelect: false } });
    const deps = parts();
    await expect(reload(deps)).resolves.toMatchObject({ applied: false });
    expect(deps.calls).toEqual([]);
  });

  it('keeps a connector that does not answer, to be tried again', async () => {
    put(added());
    const deps = parts();
    deps.registry.addServer = async () => {
      throw new Error('unreachable');
    };
    await expect(reload(deps)).resolves.toMatchObject({ applied: true });
    expect(deps.calls).toContain('stub notes');
  });
});
