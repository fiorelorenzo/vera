const mockSaveBuffer = jest.fn();
const mockDeleteFile = jest.fn();
const mockGetStrategyFunctions = jest.fn();
const mockGetFileStrategy = jest.fn();
const mockGetStorageMetadata = jest.fn();
const mockResolveRequestTenantId = jest.fn();
const mockCreateDeploymentSkillMethods = jest.fn((methods) => methods);
const mockSaveSkillFileContent = jest.fn();
const mockSaveSkillManagementFileContent = jest.fn();
let mockSaverDeps;
let mockManagementSaverDeps;
const mockCreateSkillFileSaver = jest.fn((deps) => {
  mockSaverDeps = deps;
  return mockSaveSkillFileContent;
});
const mockCreateSkillManagementFileSaver = jest.fn((deps) => {
  mockManagementSaverDeps = deps;
  return mockSaveSkillManagementFileContent;
});
const mockReadWorkspaceFile = jest.fn();
const mockSearchWorkspace = jest.fn();
const mockListWorkspaceFiles = jest.fn();
const mockWriteWorkspaceFile = jest.fn();
const mockPreviewWorkspaceEdit = jest.fn();
const mockEditWorkspaceFile = jest.fn();

jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: (...args) => mockGetStrategyFunctions(...args),
}));

jest.mock('~/server/services/Files/Code/crud', () => ({
  batchUploadCodeEnvFiles: jest.fn(),
}));

jest.mock('~/server/services/Files/Code/process', () => ({
  getSessionInfo: jest.fn(),
  checkIfActive: jest.fn(),
  readSandboxFile: jest.fn(),
  readWorkspaceFile: (...args) => mockReadWorkspaceFile(...args),
  searchWorkspace: (...args) => mockSearchWorkspace(...args),
  listWorkspaceFiles: (...args) => mockListWorkspaceFiles(...args),
  writeWorkspaceFile: (...args) => mockWriteWorkspaceFile(...args),
  previewWorkspaceEdit: (...args) => mockPreviewWorkspaceEdit(...args),
  editWorkspaceFile: (...args) => mockEditWorkspaceFile(...args),
  writeSandboxFile: jest.fn(),
}));

jest.mock('@librechat/api', () => ({
  checkAccess: jest.fn(),
  createDeploymentSkillMethods: (...args) => mockCreateDeploymentSkillMethods(...args),
  createSkillFileSaver: (...args) => mockCreateSkillFileSaver(...args),
  createSkillManagementFileSaver: (...args) => mockCreateSkillManagementFileSaver(...args),
  createSkillStorageResolver:
    ({ getFileStrategy, getStrategyFunctions }) =>
    (config, { isImage }) => {
      const source = getFileStrategy(config, { context: 'skill_file', isImage });
      return { source, saveBuffer: getStrategyFunctions(source).saveBuffer };
    },
  enrichWithSkillConfigurable: jest.fn(),
  getDeploymentSkillDownloadStream: jest.fn(),
  getStorageMetadata: (...args) => mockGetStorageMetadata(...args),
  isDeploymentSkillFileSource: jest.fn(() => false),
  mergeDeploymentSkillIds: jest.fn((ids = []) => ids),
  markPersonalSkillIds: jest.fn((ids) => ids),
  resolveRequestTenantId: (...args) => mockResolveRequestTenantId(...args),
}));

jest.mock('librechat-data-provider', () => ({
  AccessRoleIds: { SKILL_OWNER: 'SKILL_OWNER' },
  FileContext: { skill_file: 'skill_file' },
  PermissionBits: { EDIT: 2 },
  Permissions: { USE: 'USE', CREATE: 'CREATE' },
  PermissionTypes: { SKILLS: 'SKILLS' },
  PrincipalType: { USER: 'USER' },
  ResourceType: { SKILL: 'SKILL' },
  isEphemeralAgentId: jest.fn(() => false),
}));

jest.mock('~/server/services/PermissionService', () => ({
  checkPermission: jest.fn(),
  grantPermission: jest.fn(),
}));

jest.mock('~/server/services/Skills/deletion', () => ({
  deleteSkillForLegacy: jest.fn(),
}));

jest.mock('~/server/utils/getFileStrategy', () => ({
  getFileStrategy: (...args) => mockGetFileStrategy(...args),
}));

const mockDb = {
  getSkillFileByPath: jest.fn(),
  upsertSkillFile: jest.fn(),
};

jest.mock('~/models', () => mockDb);

const { mergeDeploymentSkillIds } = require('@librechat/api');
const {
  getSkillToolDeps,
  withDeploymentSkillIds,
  getSkillManagementFileSaver,
  buildAgentToolContext,
  canAuthorSkillFiles,
} = require('./skillDeps');

describe('skillDeps buildAgentToolContext', () => {
  /** The chat voice as stored: on the custom endpoint `claude`, which declares `provider: anthropic`. */
  const storedAgent = {
    id: 'agent_vera',
    provider: 'claude',
    model: 'claude-opus-5-5',
    tools: ['take_screenshot_mcp_browser'],
  };

  it('creates the run tools for the provider the run settled, not the endpoint name', () => {
    const context = buildAgentToolContext({
      agent: storedAgent,
      config: { id: 'agent_vera', provider: 'anthropic' },
    });

    expect(context.agent.provider).toBe('anthropic');
    expect(context.agent).toMatchObject({ id: 'agent_vera', tools: storedAgent.tools });
    expect(storedAgent.provider).toBe('claude');
  });

  it('carries the endpoint the run settled, which the spend ledger reads from the context', () => {
    const context = buildAgentToolContext({
      agent: storedAgent,
      config: { id: 'agent_vera', provider: 'anthropic', endpoint: 'claude' },
    });

    expect(context.agent.endpoint).toBe('claude');
    expect(storedAgent.endpoint).toBeUndefined();
  });

  it('keeps the stored provider when the run settled none', () => {
    const context = buildAgentToolContext({ agent: storedAgent, config: {} });

    expect(context.agent.provider).toBe('claude');
  });
});

describe('skillDeps canAuthorSkillFiles', () => {
  const run = (agent) =>
    canAuthorSkillFiles({
      agent: { id: 'agent_1', ...agent },
      skillCreateAllowed: true,
      skillsCapabilityEnabled: true,
    });

  const saved = process.env.TENANT_SKILLS_URL;
  afterEach(() => {
    if (saved === undefined) {
      delete process.env.TENANT_SKILLS_URL;
    } else {
      process.env.TENANT_SKILLS_URL = saved;
    }
  });

  it('offers the authoring tools to an agent that reads or writes skills', () => {
    delete process.env.TENANT_SKILLS_URL;
    expect(run({ skills_enabled: true })).toBe(true);
    expect(run({ skill_authoring_enabled: true })).toBe(true);
    expect(run({})).toBe(false);
  });

  it('offers them to nobody where the skills service writes the skills', () => {
    process.env.TENANT_SKILLS_URL = 'http://127.0.0.1:8323';
    expect(run({ skills_enabled: true })).toBe(false);
    expect(run({ skill_authoring_enabled: true })).toBe(false);
  });
});

describe('skillDeps withDeploymentSkillIds', () => {
  const ACCESS = {
    owner: 'owner@example.com',
    member: { grants: [], voices: ['*'], connectors: ['*'], sections: ['skills'] },
    roles: [{ name: 'root', admin: true, members: ['boss@example.com'], grants: [] }],
  };
  afterEach(() => {
    delete process.env.TENANT_ACCESS;
  });

  it("asks for the owner's learned skills only for the owner and an administrator", async () => {
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
    const asked = async (email) => {
      mergeDeploymentSkillIds.mockClear();
      await withDeploymentSkillIds(['a'], { id: 'x', email });
      return mergeDeploymentSkillIds.mock.calls[0];
    };
    // With several users the ids the ACL gives a person are narrowed to the skills they wrote: this person wrote none.
    expect(await asked('owner@example.com')).toEqual([
      [],
      { includeOwnerOnly: true, personKey: 'x' },
    ]);
    expect((await asked('boss@example.com'))[1]).toEqual({
      includeOwnerOnly: true,
      personKey: 'x',
    });
    expect((await asked('member@example.com'))[1]).toEqual({
      includeOwnerOnly: false,
      personKey: 'x',
    });
  });

  it("asks for the signed-in person's own library skills, by the user's key and never by a body", async () => {
    const asked = async (user) => {
      mergeDeploymentSkillIds.mockClear();
      await withDeploymentSkillIds([], user);
      return mergeDeploymentSkillIds.mock.calls[0][1].personKey;
    };
    expect(await asked({ id: 'Alice-1' })).toBe('alice-1');
    expect(await asked({ _id: 'bob' })).toBe('bob');
    expect(await asked({ id: '../etc' })).toBeUndefined();
  });
});

describe('skillDeps saveSkillFileContent', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetFileStrategy.mockReturnValue('s3');
    mockGetStrategyFunctions.mockReturnValue({
      saveBuffer: mockSaveBuffer,
      deleteFile: mockDeleteFile,
    });
    mockSaveBuffer.mockResolvedValue('https://files.example.test/uploads/file.txt');
    mockDeleteFile.mockResolvedValue(undefined);
    mockGetStorageMetadata.mockReturnValue({
      storageKey: 'uploads/file.txt',
      storageRegion: 'us-east-2',
    });
    mockResolveRequestTenantId.mockReturnValue('tenant-1');
    mockDb.getSkillFileByPath.mockResolvedValue(null);
  });

  it('exposes the stable attached-workspace reader to agent handlers', () => {
    expect(getSkillToolDeps().readWorkspaceFile).toBeDefined();
    getSkillToolDeps().readWorkspaceFile({ file_path: 'src/app.ts' });
    expect(mockReadWorkspaceFile).toHaveBeenCalledWith({ file_path: 'src/app.ts' });
  });

  it('exposes the stable attached-workspace searcher to agent handlers', () => {
    expect(getSkillToolDeps().searchWorkspace).toBeDefined();
    getSkillToolDeps().searchWorkspace({ query: 'needle' });
    expect(mockSearchWorkspace).toHaveBeenCalledWith({ query: 'needle' });
  });

  it('exposes the stable attached-workspace file lister to agent handlers', () => {
    expect(getSkillToolDeps().listWorkspaceFiles).toBeDefined();
    getSkillToolDeps().listWorkspaceFiles({ path: 'src' });
    expect(mockListWorkspaceFiles).toHaveBeenCalledWith({ path: 'src' });
  });

  it('exposes attached-workspace mutations to agent handlers', () => {
    getSkillToolDeps().writeWorkspaceFile({ path: 'src/new.ts' });
    getSkillToolDeps().previewWorkspaceEdit({ path: 'src/app.ts' });
    getSkillToolDeps().editWorkspaceFile({ path: 'src/app.ts' });
    expect(mockWriteWorkspaceFile).toHaveBeenCalledWith({ path: 'src/new.ts' });
    expect(mockPreviewWorkspaceEdit).toHaveBeenCalledWith({ path: 'src/app.ts' });
    expect(mockEditWorkspaceFile).toHaveBeenCalledWith({ path: 'src/app.ts' });
  });

  it('wires the typed saver to the existing database and storage strategies', async () => {
    expect(mockSaverDeps.getSkillFileByPath).toBe(mockDb.getSkillFileByPath);
    expect(mockSaverDeps.upsertSkillFile).toBe(mockDb.upsertSkillFile);
    expect(mockSaverDeps.getStrategyFunctions).toBeDefined();
    expect(mockManagementSaverDeps).toBe(mockSaverDeps);
    const req = { user: { id: 'user-1' }, config: {} };
    const storage = mockSaverDeps.resolveStorage(req, { isImage: false });
    expect(storage).toEqual({ source: 's3', saveBuffer: mockSaveBuffer });
    expect(mockGetFileStrategy).toHaveBeenCalledWith(req.config, {
      context: 'skill_file',
      isImage: false,
    });

    const params = {
      req,
      skillId: 'skill-1',
      relativePath: 'references/template.html',
      content: '<html></html>',
      mimeType: 'text/html',
      expectedFileId: 'revision-1',
      createOnly: false,
    };
    mockSaveSkillFileContent.mockResolvedValue({ bytes: 13, relativePath: params.relativePath });
    await expect(getSkillToolDeps().saveSkillFileContent(params)).resolves.toEqual({
      bytes: 13,
      relativePath: params.relativePath,
    });
    expect(mockSaveSkillFileContent).toHaveBeenCalledWith(params);
  });

  it('uses an independent management saver for existing content-only PUT requests', async () => {
    const params = {
      req: { user: { id: 'user-1' } },
      skillId: 'skill-1',
      relativePath: 'references/template.html',
      content: '<html></html>',
      mimeType: 'text/plain',
    };
    mockSaveSkillManagementFileContent.mockResolvedValue({
      bytes: 13,
      relativePath: params.relativePath,
    });
    await expect(getSkillManagementFileSaver()(params)).resolves.toEqual({
      bytes: 13,
      relativePath: params.relativePath,
    });
    expect(mockSaveSkillManagementFileContent).toHaveBeenCalledWith(params);
    expect(mockSaveSkillFileContent).not.toHaveBeenCalled();
  });
});
