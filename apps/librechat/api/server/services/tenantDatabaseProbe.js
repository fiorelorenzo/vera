/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * Proves a PostgreSQL connection through the real database server before a connector is saved. The catalog's `postgres` connector
 * runs `node /app/mcp/postgres-launch.mjs` over stdio (`deploy/overlay/mcp`, docs/administer/database.md): the launcher reads the connection from
 * its environment, writes the configuration `@bytebase/dbhub` needs into a private directory and runs it. This starts that same launcher with
 * the connection the person typed, speaks MCP to it over stdio (initialize, tools/list and one `search_objects` call, a read) and stops it.
 *
 * What comes back is a verdict and counts, never what the database or the server said: the launcher's and the server's own text can name a
 * host or a user, so it is read only to class the failure (`code`), and the sentence is ours. The process gets the connection and a PATH and
 * nothing else of the head's environment.
 */
const { spawn } = require('node:child_process');

const LAUNCHER = '/app/mcp/postgres-launch.mjs';
const CONNECTION_ENV = 'POSTGRES_CONNECTION';
const READ_ONLY_FLAG = '--read-only';
const PROTOCOL_VERSION = '2025-06-18';
/** The whole probe, from the process start (which includes the SSH tunnel and the connection) to its answer. */
const TIMEOUT_MS = 30_000;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR = 16 * 1024;

const REASONS = Object.freeze({
  not_connection: 'The connection is not complete.',
  auth: 'The database refused that user or password.',
  host_not_found: 'The host was not found.',
  unreachable: 'The database did not answer at that host and port.',
  tls: 'The database and the assistant could not agree on encryption (check the SSL mode).',
  ssh: 'The SSH tunnel could not be opened.',
  database_missing: 'There is no database with that name.',
  not_available: 'The database server is not available in this installation.',
  call_failed: 'The database answered, but the check query failed.',
  timeout: 'The database did not answer in time.',
  failed: 'The connection could not be opened.',
});

/** What the launcher's or the server's text says went wrong, as one of our codes. The text itself is never kept or returned. */
function classify(output) {
  if (/postgres-launch: .*(is not set|is not a connection)/.test(output)) return 'not_connection';
  // The server prints the connection it opens (with the SSL mode in it) before it fails: only its own verdict line says why.
  const stderr = /Fatal error: ([^\n]*)/.exec(output)?.[1] ?? output;
  if (
    /password authentication failed|no pg_hba|authentication failed|role ".*" does not exist|SASL/i.test(
      stderr,
    )
  )
    return 'auth';
  if (/does not exist/i.test(stderr) && /database/i.test(stderr)) return 'database_missing';
  if (/ssh|handshake failed|all configured authentication methods failed/i.test(stderr))
    return 'ssh';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(stderr)) return 'host_not_found';
  if (/certificate|self.signed|SSL|TLS|does not support/i.test(stderr)) return 'tls';
  if (/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|timeout|ECONNRESET/i.test(stderr))
    return 'unreachable';
  if (/ENOENT|Cannot find module/i.test(stderr)) return 'not_available';
  return 'failed';
}

/** How many items a tool's answer holds: the first text content parsed as JSON, an array's length or the length of the first array found one level down. */
function countOf(result) {
  const text = Array.isArray(result?.content)
    ? result.content.find((part) => part?.type === 'text' && typeof part.text === 'string')?.text
    : undefined;
  if (text == null || text.length > MAX_LINE_BYTES) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const find = (value, depth) => {
    if (Array.isArray(value)) return value.length;
    if (value == null || typeof value !== 'object' || depth > 2) return undefined;
    for (const inner of Object.values(value)) {
      const found = find(inner, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return find(parsed, 0);
}

/**
 * @param {{ spawn?: typeof spawn, launcher?: string, timeoutMs?: number }} [options] a test stands in its own process.
 * @returns {(input: { connection: string, readOnly: boolean }) => Promise<{ ok: boolean, tools?: number, call?: { ok: boolean, count?: number }, code?: string, reason?: string }>}
 */
function createDatabaseProbe({
  spawn: spawnImpl = spawn,
  launcher = LAUNCHER,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  return function probe({ connection, readOnly }) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawnImpl(process.execPath, [launcher, ...(readOnly ? [READ_ONLY_FLAG] : [])], {
          env: { PATH: process.env.PATH ?? '', [CONNECTION_ENV]: connection },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch {
        resolve({ ok: false, code: 'not_available', reason: REASONS.not_available });
        return;
      }
      let settled = false;
      let stderr = '';
      let buffer = '';
      let nextId = 1;
      const waiting = new Map();
      const timer = setTimeout(
        () => finish({ ok: false, code: 'timeout', reason: REASONS.timeout }),
        timeoutMs,
      );
      timer.unref?.();

      function finish(verdict) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const reject of waiting.values()) reject.reject(new Error('closed'));
        waiting.clear();
        try {
          child.stdin.end();
        } catch {
          // The process is already gone.
        }
        child.kill('SIGTERM');
        // A process that ignores SIGTERM is cut shortly after; the launcher's own cleanup runs on the first.
        setTimeout(() => child.kill('SIGKILL'), 2000).unref?.();
        resolve(verdict);
      }

      const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
      const ask = (method, params) =>
        new Promise((ok, reject) => {
          const id = nextId++;
          waiting.set(id, { ok, reject });
          send({ jsonrpc: '2.0', id, method, params });
        });

      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.length > MAX_LINE_BYTES) {
          finish({ ok: false, code: 'failed', reason: REASONS.failed });
          return;
        }
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at).trim();
          buffer = buffer.slice(at + 1);
          if (line === '') continue;
          let message;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          const pending = message?.id !== undefined ? waiting.get(message.id) : undefined;
          if (pending) {
            waiting.delete(message.id);
            pending.ok(message);
          }
        }
      });
      child.stderr.on('data', (chunk) => {
        if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8');
      });
      child.on('error', () =>
        finish({ ok: false, code: 'not_available', reason: REASONS.not_available }),
      );
      child.on('close', () => {
        // The process ended before the probe did: what it printed says why, as a class.
        const code = classify(stderr);
        finish({ ok: false, code, reason: REASONS[code] });
      });

      (async () => {
        const init = await ask('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'assistant-settings', version: '1.0' },
        });
        if (init.error || init.result == null) {
          finish({ ok: false, code: 'failed', reason: REASONS.failed });
          return;
        }
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        const listed = await ask('tools/list', {});
        const names = Array.isArray(listed.result?.tools)
          ? listed.result.tools.map((tool) => tool?.name)
          : [];
        if (!names.includes('search_objects')) {
          finish({ ok: false, code: 'failed', reason: REASONS.failed });
          return;
        }
        const called = await ask('tools/call', {
          name: 'search_objects',
          arguments: { object_type: 'schema' },
        });
        if (called.error || called.result == null || called.result.isError === true) {
          const code = classify(stderr) === 'failed' ? 'call_failed' : classify(stderr);
          finish({
            ok: false,
            tools: names.length,
            call: { ok: false },
            code,
            reason: REASONS[code],
          });
          return;
        }
        const count = countOf(called.result);
        finish({
          ok: true,
          tools: names.length,
          call: count === undefined ? { ok: true } : { ok: true, count },
        });
      })().catch(() =>
        finish({ ok: false, code: classify(stderr), reason: REASONS[classify(stderr)] }),
      );
    });
  };
}

module.exports = { createDatabaseProbe, classify, countOf, REASONS, LAUNCHER };
