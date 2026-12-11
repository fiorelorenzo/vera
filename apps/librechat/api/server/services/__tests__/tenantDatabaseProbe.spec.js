const { mkdtempSync, rmSync, writeFileSync, readdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createDatabaseProbe, classify, countOf } = require('../tenantDatabaseProbe');

/**
 * A stand-in for the PostgreSQL launcher: it reads the connection it was given (here a small JSON document, not the real one), and
 * acts as the mode in it says, the way the launcher and the database server behind it do. It reports the environment it was given.
 */
const FAKE = `
const mode = JSON.parse(Buffer.from(process.env.POSTGRES_CONNECTION ?? '', 'base64').toString('utf8') || '{}').mode;
if (mode === 'env') { process.stdout.write(JSON.stringify({ keys: Object.keys(process.env).sort(), argv: process.argv.slice(2) }) + '\\n'); }
const fail = (text) => { process.stderr.write(text + '\\n'); process.exit(1); };
if (mode === 'auth') fail('Connecting to 1 database source(s)...\\n  - default: postgres://u:****@h:1/d?sslmode=disable\\nFatal error: error: password authentication failed for user "u"');
if (mode === 'tls') fail('  - default: postgres://u:****@h:1/d?sslmode=require\\nFatal error: Error: The server does not support SSL connections');
if (mode === 'unreachable') fail('  - default: postgres://u:****@h:1/d?sslmode=disable\\nFatal error: Error: connect ECONNREFUSED 10.0.0.1:5432');
if (mode === 'hang') setInterval(() => {}, 1000);
else {
  let buffer = '';
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      if (message.id === undefined) continue;
      const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
      if (message.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } });
      else if (message.method === 'tools/list') reply({ tools: mode === 'no_search' ? [{ name: 'execute_sql' }] : [{ name: 'execute_sql' }, { name: 'search_objects' }] });
      else if (message.method === 'tools/call') {
        if (mode === 'call_failed') reply({ isError: true, content: [{ type: 'text', text: 'secret-host-name exploded' }] });
        else if (mode === 'nocount') reply({ content: [{ type: 'text', text: 'plain text' }] });
        else reply({ content: [{ type: 'text', text: JSON.stringify({ success: true, data: { results: [{ name: 'public' }, { name: 'audit' }] } }) }] });
      }
    }
  });
}
`;

describe('the database probe', () => {
  let dir;
  let launcher;
  let probe;
  const connection = (mode) => Buffer.from(JSON.stringify({ mode })).toString('base64');
  const run = (mode, readOnly = true) => probe({ connection: connection(mode), readOnly });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'database-probe-'));
    launcher = join(dir, 'fake-launcher.js');
    writeFileSync(launcher, FAKE);
    probe = createDatabaseProbe({ launcher, timeoutMs: 1500 });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('starts the launcher, asks for its tools and one search_objects call, and answers a verdict with a count', async () => {
    expect(await run('ok')).toEqual({ ok: true, tools: 2, call: { ok: true, count: 2 } });
    expect(await run('nocount')).toEqual({ ok: true, tools: 2, call: { ok: true } });
  });

  it('gives the launcher the connection and a PATH and nothing else of the head, and the read-only flag when asked', async () => {
    process.env.JWT_SECRET = 'must-not-leak';
    const seen = [];
    const spy = createDatabaseProbe({
      launcher,
      timeoutMs: 1500,
      spawn: (command, args, options) => {
        seen.push({ args, env: Object.keys(options.env).sort() });
        return require('node:child_process').spawn(command, args, options);
      },
    });
    await spy({ connection: connection('ok'), readOnly: true });
    await spy({ connection: connection('ok'), readOnly: false });
    delete process.env.JWT_SECRET;
    expect(seen[0].env).toEqual(['PATH', 'POSTGRES_CONNECTION']);
    expect(seen[0].args).toEqual([launcher, '--read-only']);
    expect(seen[1].args).toEqual([launcher]);
  });

  it("classes a failure by the server's own last line, never by the connection it printed, and never repeats the text", async () => {
    const auth = await run('auth');
    expect(auth).toEqual({
      ok: false,
      code: 'auth',
      reason: 'The database refused that user or password.',
    });
    expect(await run('tls')).toMatchObject({ ok: false, code: 'tls' });
    expect(await run('unreachable')).toMatchObject({ ok: false, code: 'unreachable' });
    const failed = await run('call_failed');
    expect(failed).toMatchObject({ ok: false, tools: 2, call: { ok: false }, code: 'call_failed' });
    expect(JSON.stringify(failed)).not.toContain('secret-host-name');
    expect(await run('no_search')).toMatchObject({ ok: false, code: 'failed' });
  });

  it('stops a launcher that does not answer in time, and a launcher that is not there', async () => {
    expect(await run('hang')).toMatchObject({ ok: false, code: 'timeout' });
    const missing = createDatabaseProbe({ launcher: join(dir, 'missing.js'), timeoutMs: 1500 });
    expect(await missing({ connection: connection('ok'), readOnly: true })).toMatchObject({
      ok: false,
      code: 'not_available',
    });
    expect(readdirSync(dir)).toEqual(['fake-launcher.js']);
  });

  it('classifies what the launcher and the server print', () => {
    expect(
      classify(
        'postgres-launch: POSTGRES_CONNECTION is not set: the connector has no connection saved',
      ),
    ).toBe('not_connection');
    expect(classify('Fatal error: getaddrinfo ENOTFOUND db.example.test')).toBe('host_not_found');
    expect(classify('Fatal error: error: database "x" does not exist')).toBe('database_missing');
    expect(classify('Fatal error: All configured authentication methods failed')).toBe('ssh');
    expect(
      classify(
        '  - default: postgres://u:****@h/d?sslmode=disable\nFatal error: connect ETIMEDOUT 1.2.3.4:5432',
      ),
    ).toBe('unreachable');
    expect(classify('something else')).toBe('failed');
  });

  it("counts the first array it finds in a tool's answer, and nothing when there is none", () => {
    const text = (value) => ({
      content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    });
    expect(countOf(text([1, 2, 3]))).toBe(3);
    expect(countOf(text({ data: { results: [1] } }))).toBe(1);
    expect(countOf(text({ ok: true }))).toBeUndefined();
    expect(countOf(text('not json'))).toBeUndefined();
    expect(countOf({})).toBeUndefined();
  });
});
