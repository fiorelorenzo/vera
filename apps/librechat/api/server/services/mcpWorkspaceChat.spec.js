/**
 * A file crosses between the conversation and a voice's workspace folder without passing through the model. Storage and the database are the
 * specs' fakes; the workspace service is a real loopback HTTP server that keeps what it receives and who asked. Under test: whose file is read
 * (only the person's own, of this conversation), that the bytes the service gets equal the stored ones, that a file handed to the chat is a record
 * of that person with the right bytes and type, and that a file past the cap is refused with a message.
 */
const http = require('http');
const crypto = require('crypto');
const { Readable } = require('stream');

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

const {
  workspaceChatTool,
  saveAttachmentToWorkspace,
  sendWorkspaceFileToChat,
} = require('./mcpWorkspaceChat');
const { FILE_LINKS_ARTIFACT } = require('./mcpFileLinks');
const { IDENTITY_ENV } = require('../../test/identity');

const KEY = 'k'.repeat(64);
const BEARER = 'workspace-bearer';
const MIB = 1024 * 1024;
const USER = { id: 'user-1', email: 'u1@example.com', tenantId: 'tenant-a' };
const claimsOf = (header) =>
  JSON.parse(Buffer.from(String(header).split('.')[1], 'base64url').toString('utf8'));
/** A CSV with accents, CRLF and a quoted newline: a text round trip that is not byte-exact shows. */
const CSV = Buffer.from('name;amount\r\nCaffè "Roma";1.500,00\r\n"two\nlines";3\r\n', 'utf8');

const startWorkspace = async () => {
  const state = { puts: [], files: new Map(), failPut: null };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const meta = {
      route: url.pathname,
      path: url.searchParams.get('path'),
      overwrite: url.searchParams.get('overwrite'),
      authorization: req.headers.authorization,
      identity: req.headers['x-vera-identity'],
    };
    if (url.pathname === '/v1/put') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        state.puts.push({ ...meta, body });
        const failed = state.failPut;
        res.writeHead(failed?.status ?? 200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            failed
              ? { ok: false, error: failed.error }
              : {
                  ok: true,
                  path: meta.path,
                  size: body.length,
                  type: 'text/csv',
                  sha256: crypto.createHash('sha256').update(body).digest('hex'),
                },
          ),
        );
      });
      return;
    }
    const file = state.files.get(meta.path);
    state.puts.push(meta);
    if (!file) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'not found' }));
    }
    res.writeHead(200, { 'content-type': file.type, 'content-length': String(file.body.length) });
    return res.end(file.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

const makeEnv = (url) => ({
  TENANT_WORKSPACE_URL: url,
  WORKSPACE_API_KEY: BEARER,
  ...IDENTITY_ENV,
  TENANT_VOICE_AGENTS: JSON.stringify({ agent_elia: 'elia' }),
});

const upload = {
  _id: 'r1',
  file_id: 'f-csv',
  user: 'user-1',
  tenantId: 'tenant-a',
  conversationId: 'conv-a',
  filename: 'sales.csv',
  type: 'text/csv',
  source: 'local',
  filepath: '/uploads/user-1/f-csv__sales.csv',
  bytes: CSV.length,
};

/** The attachment side: the person's file records, the conversation's messages, and a store that returns `bytes` for any path. */
const attachmentDeps = (records, { bytes = CSV, messages = [] } = {}) => ({
  FileSources: { text: 'text', local: 'local' },
  getMessages: jest.fn(async (filter) =>
    messages.filter(
      (message) =>
        message.conversationId === filter.conversationId &&
        message.user === filter.user &&
        [...(message.files ?? []), ...(message.attachments ?? [])].some((file) =>
          filter.$or.some((clause) => Object.values(clause)[0] === file.file_id),
        ),
    ),
  ),
  getFiles: jest.fn(async (filter) =>
    records.filter((record) => record.file_id === filter.file_id && record.user === filter.user),
  ),
  getStrategyFunctions: () => ({ getDownloadStream: async () => Readable.from([bytes]) }),
});

const fileLinkDeps = () => {
  const kept = { saved: [], records: [], strategies: [] };
  return {
    kept,
    deps: {
      FileContext: { message_attachment: 'message_attachment' },
      sanitizeFilename: (name) => name.replace(/[^\w.-]/g, '_'),
      getStorageMetadata: () => ({}),
      getRetentionExpiry: async () => ({}),
      getFileStrategy: (_config, { isImage }) => {
        kept.strategies.push({ isImage });
        return 'local';
      },
      getStrategyFunctions: () => ({
        saveBuffer: async ({ userId, fileName, buffer, basePath = 'images' }) => {
          kept.saved.push({ userId, fileName, buffer });
          return `/${basePath}/${userId}/${fileName}`;
        },
        deleteFile: async () => {},
      }),
      createFile: jest.fn(async (data) => {
        kept.records.push(data);
        return { ...data };
      }),
      determineFileType: async () => undefined,
      mimeFromName: (name) => (name.endsWith('.csv') ? 'text/csv' : null),
    },
  };
};

describe('workspaceChatTool', () => {
  it('names the two tools only on a server that declares workspaceChatFiles', () => {
    expect(workspaceChatTool({ workspaceChatFiles: true }, 'workspace_save_attachment')).toBe(
      'workspace_save_attachment',
    );
    expect(workspaceChatTool({ workspaceChatFiles: true }, 'workspace_send_to_chat')).toBe(
      'workspace_send_to_chat',
    );
    expect(workspaceChatTool({ workspaceChatFiles: true }, 'workspace_write')).toBeNull();
    expect(workspaceChatTool({}, 'workspace_save_attachment')).toBeNull();
    expect(workspaceChatTool(undefined, 'workspace_send_to_chat')).toBeNull();
  });
});

describe('saveAttachmentToWorkspace: a file of the conversation into the voice’s folder', () => {
  let workspace;
  let env;
  beforeAll(async () => {
    workspace = await startWorkspace();
    env = makeEnv(workspace.url);
  });
  afterAll(() => workspace.close());
  beforeEach(() => {
    workspace.state.puts.length = 0;
    workspace.state.failPut = null;
  });

  const save = (toolArguments, deps, extra = {}) =>
    saveAttachmentToWorkspace({
      toolArguments,
      user: USER,
      conversationId: 'conv-a',
      agentId: 'agent_elia',
      env,
      deps,
      getAppConfig: async () => ({}),
      ...extra,
    });

  it('puts the CSV into the folder byte for byte, as the signed person and voice, and answers with no bytes', async () => {
    const [text, artifact] = await save(
      { file_id: 'f-csv', path: 'data/sales.csv' },
      attachmentDeps([upload]),
    );
    expect(workspace.state.puts).toHaveLength(1);
    const [put] = workspace.state.puts;
    expect(put.body.equals(CSV)).toBe(true);
    expect(put).toMatchObject({
      route: '/v1/put',
      path: 'data/sales.csv',
      authorization: `Bearer ${BEARER}`,
    });
    expect(put.overwrite).toBeNull();
    expect(claimsOf(put.identity)).toMatchObject({
      uid: 'user-1',
      aud: 'workspace',
      voice: 'elia',
    });
    expect(artifact).toBeUndefined();
    expect(JSON.parse(text)).toMatchObject({
      path: 'data/sales.csv',
      size: CSV.length,
      sha256: crypto.createHash('sha256').update(CSV).digest('hex'),
    });
    expect(text).not.toContain('Roma');
  });

  it('keeps the file’s own name without a path, and passes overwrite on', async () => {
    await save({ file_id: 'f-csv', overwrite: true }, attachmentDeps([upload]));
    expect(workspace.state.puts[0]).toMatchObject({ path: 'sales.csv', overwrite: '1' });
  });

  it('refuses a file id of another person as not found, and reads nothing', async () => {
    const theirs = { ...upload, file_id: 'f-theirs', user: 'user-2' };
    const deps = attachmentDeps([upload, theirs]);
    await expect(save({ file_id: 'f-theirs' }, deps)).rejects.toThrow(
      /no file of this conversation has the id "f-theirs"/,
    );
    expect(workspace.state.puts).toHaveLength(0);
  });

  it('refuses the person’s own file of another conversation, and takes one the person attached to this turn', async () => {
    const older = { ...upload, file_id: 'f-old', conversationId: 'conv-b' };
    await expect(save({ file_id: 'f-old' }, attachmentDeps([older]))).rejects.toThrow(
      /no file of this conversation/,
    );
    expect(workspace.state.puts).toHaveLength(0);
    const fresh = { ...upload, file_id: 'f-new', conversationId: undefined };
    await save({ file_id: 'f-new' }, attachmentDeps([fresh]), {
      requestFiles: [{ file_id: 'f-new' }],
    });
    expect(workspace.state.puts[0].body.equals(CSV)).toBe(true);
  });

  it('refuses a file past 25 MiB with the sizes said, and sends nothing', async () => {
    const big = { ...upload, bytes: 26 * MIB };
    await expect(save({ file_id: 'f-csv' }, attachmentDeps([big]))).rejects.toThrow(
      /26\.0 MB, over the 25\.0 MB a workspace file can be/,
    );
    expect(workspace.state.puts).toHaveLength(0);
  });

  it('refuses a stored file that turns out larger than its record said', async () => {
    const liar = { ...upload, bytes: 10 };
    const deps = attachmentDeps([liar], { bytes: Buffer.alloc(26 * MIB, 1) });
    await expect(save({ file_id: 'f-csv' }, deps)).rejects.toThrow(/larger than/);
    expect(workspace.state.puts).toHaveLength(0);
  });

  it('says what the service refused: a name that is taken, a full workspace', async () => {
    workspace.state.failPut = { status: 409, error: 'already exists' };
    await expect(save({ file_id: 'f-csv' }, attachmentDeps([upload]))).rejects.toThrow(
      /already exists in your workspace folder; pass overwrite: true/,
    );
    workspace.state.failPut = { status: 507, error: 'storage quota reached' };
    await expect(save({ file_id: 'f-csv' }, attachmentDeps([upload]))).rejects.toThrow(
      /workspace is full/,
    );
  });

  it('refuses a call that is no voice’s, an unknown argument and a missing id', async () => {
    const deps = attachmentDeps([upload]);
    await expect(save({ file_id: 'f-csv' }, deps, { agentId: 'agent_other' })).rejects.toThrow(
      /not made by a voice/,
    );
    await expect(save({ file_id: 'f-csv', content: 'x' }, deps)).rejects.toThrow(
      /unknown argument/,
    );
    await expect(save({}, deps)).rejects.toThrow(/file_id must be/);
    expect(workspace.state.puts).toHaveLength(0);
  });
});

describe('sendWorkspaceFileToChat: a workspace file as an attachment of the answer', () => {
  let workspace;
  let env;
  beforeAll(async () => {
    workspace = await startWorkspace();
    env = makeEnv(workspace.url);
  });
  afterAll(() => workspace.close());
  beforeEach(() => {
    workspace.state.puts.length = 0;
    workspace.state.files.clear();
  });

  const send = (toolArguments, deps, extra = {}) =>
    sendWorkspaceFileToChat({
      toolArguments,
      user: USER,
      conversationId: 'conv-a',
      appConfig: {},
      agentId: 'agent_elia',
      env,
      deps,
      ...extra,
    });

  it('stores the bytes as the person’s own file of the conversation, with the right type, and attaches the record', async () => {
    workspace.state.files.set('out/report.csv', { type: 'text/csv', body: CSV });
    const { deps, kept } = fileLinkDeps();
    const [note, artifact] = await send({ path: 'out/report.csv' }, deps);

    expect(kept.saved).toHaveLength(1);
    expect(kept.saved[0].userId).toBe('user-1');
    expect(kept.saved[0].buffer.equals(CSV)).toBe(true);
    expect(kept.records).toHaveLength(1);
    expect(kept.records[0]).toMatchObject({
      user: 'user-1',
      tenantId: 'tenant-a',
      conversationId: 'conv-a',
      filename: 'report.csv',
      type: 'text/csv',
      bytes: CSV.length,
      context: 'message_attachment',
    });
    expect(artifact[FILE_LINKS_ARTIFACT]).toHaveLength(1);
    expect(artifact[FILE_LINKS_ARTIFACT][0].file_id).toBe(kept.records[0].file_id);
    expect(note).toContain(`file_id "${kept.records[0].file_id}"`);
    expect(note).not.toContain('Roma');
    const [read] = workspace.state.puts;
    expect(read).toMatchObject({
      route: '/v1/file',
      path: 'out/report.csv',
      authorization: `Bearer ${BEARER}`,
    });
    expect(claimsOf(read.identity)).toMatchObject({
      uid: 'user-1',
      aud: 'workspace',
      voice: 'elia',
    });
  });

  it('stores a chart as a picture of the person and the conversation, with its size, at the size it was made', async () => {
    const sharp = require('sharp');
    const chart = await sharp({
      create: { width: 2000, height: 600, channels: 3, background: '#ffffff' },
    })
      .png()
      .toBuffer();
    workspace.state.files.set('chart.png', { type: 'application/octet-stream', body: chart });
    const { deps, kept } = fileLinkDeps();
    deps.determineFileType = async () => ({ mime: 'image/png' });
    const [note, artifact] = await send({ path: 'chart.png' }, deps);

    expect(kept.strategies).toEqual([{ isImage: true }]);
    expect(kept.saved[0].buffer.equals(chart)).toBe(true);
    expect(kept.records[0]).toMatchObject({
      user: 'user-1',
      tenantId: 'tenant-a',
      conversationId: 'conv-a',
      type: 'image/png',
      width: 2000,
      height: 600,
      bytes: chart.length,
      context: 'message_attachment',
    });
    expect(kept.records[0].filepath).toBe(`/images/user-1/${kept.saved[0].fileName}`);
    expect(artifact[FILE_LINKS_ARTIFACT][0].file_id).toBe(kept.records[0].file_id);
    expect(note).toContain(`file_id "${kept.records[0].file_id}"`);
  });

  it('keeps a picture whose size cannot be read, and any other file, as a download', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(50, 1)]);
    workspace.state.files.set('broken.png', { type: 'image/png', body: png });
    const { deps, kept } = fileLinkDeps();
    deps.determineFileType = async () => ({ mime: 'image/png' });
    await send({ path: 'broken.png' }, deps);
    workspace.state.files.set('out/report.csv', { type: 'text/csv', body: CSV });
    await send({ path: 'out/report.csv' }, deps);

    expect(kept.strategies).toEqual([{ isImage: false }, { isImage: false }]);
    for (const record of kept.records) {
      expect(record.width).toBeUndefined();
      expect(record.filepath).toMatch(/^\/uploads\/user-1\//);
    }
    expect(kept.records[0].type).toBe('image/png');
  });

  it('refuses a file that is not there, an empty one and one past 25 MiB, storing nothing', async () => {
    const { deps, kept } = fileLinkDeps();
    await expect(send({ path: 'nope.csv' }, deps)).rejects.toThrow(
      /"nope.csv" is not in your workspace folder/,
    );
    workspace.state.files.set('empty.csv', { type: 'text/csv', body: Buffer.alloc(0) });
    await expect(send({ path: 'empty.csv' }, deps)).rejects.toThrow(/is empty/);
    workspace.state.files.set('big.bin', {
      type: 'application/octet-stream',
      body: Buffer.alloc(26 * MIB, 1),
    });
    await expect(send({ path: 'big.bin' }, deps)).rejects.toThrow(
      /26\.0 MB, over the 25\.0 MB a file can be to reach the chat/,
    );
    expect(kept.saved).toHaveLength(0);
    expect(kept.records).toHaveLength(0);
  });

  it('reports a record that cannot be written as a file that could not be stored', async () => {
    workspace.state.files.set('a.csv', { type: 'text/csv', body: CSV });
    const { deps } = fileLinkDeps();
    deps.createFile = jest.fn(async () => {
      throw new Error('db down');
    });
    await expect(send({ path: 'a.csv' }, deps)).rejects.toThrow(/could not be stored/);
  });

  it('refuses a call that is no voice’s and an argument it does not know', async () => {
    const { deps } = fileLinkDeps();
    await expect(send({ path: 'a.csv' }, deps, { agentId: 'agent_other' })).rejects.toThrow(
      /not made by a voice/,
    );
    await expect(send({ path: 'a.csv', user: 'user-2' }, deps)).rejects.toThrow(/unknown argument/);
  });
});
