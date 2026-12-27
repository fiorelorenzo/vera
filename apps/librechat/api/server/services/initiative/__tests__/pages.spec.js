/**
 * A round's read-only pages: what the head starts for them, and what the reader's toolbox offers of them. What the guard's read
 * mode itself allows is the guard's own tests (`guard/read-mode*.test.mjs`).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

jest.mock('~/server/services/tenantMcpCall', () => ({
  connect: jest.fn(),
  invokeTool: jest.fn(),
  approvalOf: (policy) => async () => (policy?.deny ? 'deny' : 'ask'),
  askedByArguments: () => () => null,
}));

const { createSession, readModeCommand } = require('../session');
const { createToolbox } = require('../toolbox');

const START = 'https://app.client.example/inbox';
const MOUNT = {
  type: 'stdio',
  command: 'node',
  args: [
    '/app/browser-guard/mcp-shim.mjs',
    '--page-frames',
    '--turn-tabs',
    '--workspace-tools',
    '--',
    'node',
    '/app/data/mcp/chrome-devtools-mcp.js',
    '--browserUrl',
    'http://127.0.0.1:9391',
  ],
  env: { BROWSER_INITIATOR: 'person', BROWSER_GATE_KEY: 'k' },
};

/** A stand-in for the guard's shim: it records how it was started and answers as the read mode does. */
const FAKE_SHIM = `
import { appendFileSync } from 'node:fs';
const log = process.env.FAKE_LOG;
appendFileSync(log, JSON.stringify({ args: process.argv.slice(2), initiator: process.env.BROWSER_INITIATOR }) + '\\n');
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let at; (at = buffer.indexOf('\\n')) >= 0; buffer = buffer.slice(at + 1)) {
    const { id, method, params } = JSON.parse(buffer.slice(0, at));
    if (method === 'initialize') send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'f', version: '1' } });
    else if (method === 'tools/list') send(id, { tools: ['open_page', 'take_snapshot'].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: { url: { type: 'string' } } } })) });
    else if (method === 'tools/call') {
      appendFileSync(log, JSON.stringify(params) + '\\n');
      const refused = params.arguments.url?.endsWith('/next?page=2') ? 'signed_out: the site asked to sign in' : null;
      send(id, { isError: Boolean(refused), content: [{ type: 'text', text: refused ?? 'uid=1_0 RootWebArea "Inbox" url="${START}"\\n  uid=1_1 link "Older" url="https://app.client.example/next?page=2"' }] });
    }
  }
});
process.stdin.on('end', () => { appendFileSync(log, '"closed"\\n'); process.exit(0); });
`;

let dir;
let log;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vera-pages-'));
  log = path.join(dir, 'log');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(dir, 'mcp-shim.mjs'), FAKE_SHIM);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const logged = () =>
  fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);

const held = (policy) => ({
  req: {
    user: { id: 'alice', email: 'alice@example.com' },
    config: { endpoints: { agents: { toolApproval: policy } } },
  },
  setup: {
    mcpConfig: {
      'browser-acme': {
        type: 'stdio',
        command: process.execPath,
        args: [path.join(dir, 'mcp-shim.mjs'), '--turn-tabs', '--', 'x', '--browserUrl', 'u'],
        env: { FAKE_LOG: log, BROWSER_INITIATOR: 'person' },
      },
      post: { type: 'streamable-http', url: 'https://post.example/mcp' },
    },
  },
});

const toolbox = (pages, policy) =>
  createToolbox({
    person: { id: 'alice' },
    voice: { id: 'acme', servers: [], memory: [], web: null },
    agentId: 'agent_acme',
    contextOf: async () => held(policy),
    fetchReads: async () => ({}),
    now: Date.now(),
    pages,
  });

test("the read command is the mount's own shim and server with the read flags alone before the --", () => {
  const command = readModeCommand(MOUNT, START);
  expect(command.args).toEqual([
    '/app/browser-guard/mcp-shim.mjs',
    '--read-only',
    '--read-start',
    START,
    '--',
    'node',
    '/app/data/mcp/chrome-devtools-mcp.js',
    '--browserUrl',
    'http://127.0.0.1:9391',
  ]);
  expect(command.env).toEqual({ BROWSER_INITIATOR: 'scheduled', BROWSER_GATE_KEY: 'k' });
  expect(
    readModeCommand({ command: 'node', args: ['server.js', '--browserUrl', 'u'] }, START),
  ).toBeNull();
  expect(readModeCommand({ type: 'streamable-http', url: 'https://x.example' }, START)).toBeNull();
});

test('with no start address a round has no page tool and nothing is started', async () => {
  const box = await toolbox(undefined);
  expect(box.definitions.map(({ name }) => name).filter((name) => name.includes('page'))).toEqual(
    [],
  );
  await box.close();
  expect(logged()).toEqual([]);
});

test('a start address offers the pages, only shown addresses are opened, and closing ends the process', async () => {
  const box = await toolbox([{ server: 'browser-acme', start: START }]);
  expect(box.definitions.map(({ name }) => name)).toEqual(
    expect.arrayContaining(['browser-acme__open_page', 'browser-acme__take_snapshot']),
  );
  expect(logged()[0]).toEqual({
    args: ['--read-only', '--read-start', START, '--', 'x', '--browserUrl', 'u'],
    initiator: 'scheduled',
  });

  const composed = `https://app.client.example/search?q=something`;
  expect(await box.use('browser-acme__open_page', { url: composed })).toBe(
    'error: address_not_allowed',
  );
  expect(await box.use('browser-acme__open_page', {})).toContain('RootWebArea "Inbox"');
  /** An address the page showed is opened, and the guard's refusal comes back in its own words. */
  expect(
    await box.use('browser-acme__open_page', { url: 'https://app.client.example/next?page=2' }),
  ).toBe('error: signed_out: the site asked to sign in');
  expect(
    logged()
      .filter((entry) => entry.name)
      .map((entry) => entry.arguments),
  ).toEqual([{}, { url: 'https://app.client.example/next?page=2' }]);
  expect(box.cited(START)).toBe(true);
  await box.close();
  expect(logged().at(-1)).toBe('closed');
});

test('a denied mount, or one that is no browser, is started for nobody', async () => {
  const session = createSession({
    person: { id: 'alice' },
    contextOf: async () => held({ deny: true }),
  });
  await expect(session.browse('browser-acme', START)).rejects.toThrow('tool_not_free');
  const other = createSession({ person: { id: 'alice' }, contextOf: async () => held() });
  await expect(other.browse('post', START)).rejects.toThrow('not_a_browser');
  expect(logged()).toEqual([]);
});
