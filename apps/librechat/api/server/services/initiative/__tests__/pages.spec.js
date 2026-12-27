/**
 * A round's read-only pages: what the head starts for them, and what the reader's toolbox offers of them. What the guard's read
 * mode itself allows is the guard's own tests (`guard/read-mode*.test.mjs`).
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

jest.mock('~/server/services/tenantMcpCall', () => ({
  connect: jest.fn(),
  invokeTool: jest.fn(),
  approvalOf: (policy) => async (tool) => policy?.decisions?.[tool] ?? 'allow',
  askedByArguments: () => () => null,
}));

const { MOUNT_READS, createSession, readModeCommand } = require('../session');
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
  env: {
    BROWSER_INITIATOR: 'person',
    BROWSER_GATE_KEY: 'k',
    BROWSER_TOKEN: 't',
    BROWSER_HANDOFF_URL: 'http://127.0.0.1:8321/handoff/acme',
    BROWSER_USER_ID: 'alice',
    BROWSER_WORKSPACE_KEY: 'w',
    BROWSER_WORKSPACE_URL: 'http://127.0.0.1:9000',
  },
};

/** A stand-in for the guard's shim: it records how it was started and answers as the read mode does. */
const FAKE_SHIM = `
import { appendFileSync } from 'node:fs';
const log = new URL('./log', import.meta.url);
appendFileSync(log, JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env).filter((name) => name.startsWith('BROWSER_')).sort() }) + '\\n');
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
        env: { BROWSER_INITIATOR: 'person', BROWSER_GATE_KEY: 'k', BROWSER_WORKSPACE_KEY: 'w' },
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

test("the read command is the mount's own shim and server with the read flags and a few variables alone", () => {
  const command = readModeCommand(MOUNT, START, ['files.client.example']);
  expect(command.args).toEqual([
    '/app/browser-guard/mcp-shim.mjs',
    '--read-only',
    '--read-start',
    START,
    '--read-host',
    'files.client.example',
    '--',
    'node',
    '/app/data/mcp/chrome-devtools-mcp.js',
    '--browserUrl',
    'http://127.0.0.1:9391',
  ]);
  expect(command.env).toEqual({
    BROWSER_INITIATOR: 'scheduled',
    BROWSER_GATE_KEY: 'k',
    BROWSER_TOKEN: 't',
  });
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
    env: ['BROWSER_GATE_KEY', 'BROWSER_INITIATOR'],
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

const sessionWith = (policy) =>
  createSession({ person: { id: 'alice' }, contextOf: async () => held(policy) });

test('a refused tool, an asked one that changes pages, or a server that is no browser starts nothing', async () => {
  for (const decisions of [{ wait_for: 'deny' }, { new_page: 'deny' }, { navigate_page: 'ask' }]) {
    const session = sessionWith({ enabled: true, decisions });
    await expect(session.browse('browser-acme', START)).rejects.toThrow('tool_not_free');
  }
  await expect(sessionWith().browse('post', START)).rejects.toThrow('not_a_browser');
  expect(logged()).toEqual([]);
});

test('asking about a tool that only reads does not refuse the mount, there being nobody to ask', async () => {
  const session = sessionWith({ enabled: true, decisions: { take_snapshot: 'ask' } });
  await session.browse('browser-acme', START);
  await session.close();
  expect(logged().at(-1)).toBe('closed');
});

test('what the head takes for a read is nothing the guard holds as changing a page', () => {
  const guard = path.resolve(__dirname, '../../../../../../../guard/gated-tools.mjs');
  const script = `const m = await import(${JSON.stringify(guard)}); console.log(JSON.stringify(m.PAGE_MUTATING_TOOLS));`;
  const mutating = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script]).toString(),
  );
  expect([...MOUNT_READS].filter((tool) => mutating.includes(tool))).toEqual([]);
});

test('a matter of a page rests on that profile’s ref, under a name of its own, and is settled once read', async () => {
  const ref = `${START}#page:work`;
  const box = await toolbox([{ server: 'browser-acme', start: START, ref }]);
  expect(box.cited(`${ref}/failed-post`)).toBe(true);
  expect(box.cited(`${START}#page:other/failed-post`)).toBe(false);
  expect(box.hasRead(`${ref}/failed-post`)).toBe(false);
  await box.use('browser-acme__take_snapshot', {});
  expect(box.hasRead(`${ref}/failed-post`)).toBe(true);
  await box.close();
});
