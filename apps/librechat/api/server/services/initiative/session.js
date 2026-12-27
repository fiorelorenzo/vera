/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * A person's own MCP connections, with nobody there to answer: each server is connected once, and a call the tool policy would
 * ask about or refuse is not made. A browser mount is never connected as a chat connects it: a round reads it through a process
 * of its own, the guard's shim in read mode, which can do nothing but read.
 */
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const {
  StdioClientTransport,
  getDefaultEnvironment,
} = require('@modelcontextprotocol/sdk/client/stdio.js');
const {
  createSafeUser,
  isHITLEnabled,
  normalizeServerName,
  processMCPEnv,
  toolWatchAsks,
} = require('@librechat/api');
const { Constants } = require('librechat-data-provider');
const {
  connect,
  invokeTool,
  approvalOf,
  askedByArguments,
} = require('~/server/services/tenantMcpCall');

const CALL_TIMEOUT_MS = 30_000;
/** A first page starts the profile and the browser server before it loads anything. */
const PAGE_TIMEOUT_MS = 120_000;
const GUARD_SHIM = /(?:^|\/)mcp-shim\.mjs$/;
/** All of a mount's environment the read mode is given: nothing of the workspace, of a handoff or of anything else it holds. */
const READ_ENV = [
  'BROWSER_GATE_URL',
  'BROWSER_GATE_KEY',
  'BROWSER_TOKEN',
  'BROWSER_BROKER_URL',
  'BROWSER_BROKER_TIMEOUT_MS',
  'BROWSER_RUN_ID',
];
/** The browser server's tools the read mode stands on, and those of them that change nothing (`guard/gated-tools.mjs`). */
const MOUNT_TOOLS = ['new_page', 'navigate_page', 'take_snapshot', 'wait_for', 'close_page'];
const MOUNT_READS = new Set(['new_page', 'take_snapshot', 'wait_for', 'close_page']);

/** Why something was not read, in a word of ours: nothing a connector said is ever thrown on, since it is logged. */
class SourceError extends Error {
  /** @param {string} [why] more of our own words, or a status or error name; never a connector's text */
  constructor(code, why) {
    super(code);
    this.why = why;
  }
}

/** The kind of an error a tool answered, as one of these words: the rest of its text may hold what it read. */
const KIND_OF_ERROR =
  /\b(?:401|403|404|429|50\d)\b|rate.?limit|too complex|complexity|unauthori[sz]ed|forbidden|not found|timed? ?out|invalid|validation/i;

/**
 * The command that reads a browser mount's profile and can do nothing else: the mount's own shim and browser server, with the
 * read mode's flag, the start address and the further hosts in place of the mount's flags before the `--`, and of the mount's
 * environment only `READ_ENV`. Null for anything that is not a browser mount behind the guard, so nothing else is ever started
 * this way.
 * @param {{ command?: string, args?: string[], env?: Record<string, string> } | null | undefined} config the mount's entry
 * @param {string} start the address a round was handed by code
 * @param {string[]} [hosts] further hosts of the same service, handed by the same code
 */
function readModeCommand(config, start, hosts = []) {
  const args = config?.args ?? [];
  const shim = args.findIndex((arg) => GUARD_SHIM.test(arg));
  const separator = args.indexOf('--', shim + 1);
  if (shim < 0 || separator < 0 || !args.includes('--browserUrl', separator)) {
    return null;
  }
  return {
    command: config.command,
    args: [
      ...args.slice(0, shim + 1),
      '--read-only',
      '--read-start',
      start,
      ...hosts.flatMap((host) => ['--read-host', host]),
      ...args.slice(separator),
    ],
    env: {
      ...Object.fromEntries(
        READ_ENV.filter((name) => config.env?.[name] != null).map((name) => [
          name,
          config.env[name],
        ]),
      ),
      BROWSER_INITIATOR: 'scheduled',
    },
  };
}

/**
 * @param {object} args
 * @param {{ id: string }} args.person
 * @param {(user: object) => Promise<object | null>} args.contextOf `{ req, setup }` of a person (`machineConnectors.contextOf`)
 * @param {string} [args.agentId] the voice's agent, for a session that calls as one voice
 */
function createSession({ person, contextOf, agentId }) {
  let context = null;
  const connections = new Map();
  const readers = [];

  /** The server's tool list, as the person's connection gives it; throws when there is none. */
  async function tools(server) {
    context ??= contextOf(person);
    const held = await context;
    if (held?.setup.mcpConfig?.[server] == null) {
      throw new SourceError('not_configured');
    }
    if (!connections.has(server)) {
      connections.set(server, connect({ req: held.req, server, setup: held.setup }));
    }
    const connected = await connections.get(server);
    if (connected.state !== 'connected') {
      throw new SourceError(connected.code);
    }
    return connected.tools;
  }

  /** The raw result of one call on a server `tools` answered for. */
  async function call(server, tool, args, signal) {
    const held = await context;
    const policy = held.req.config?.endpoints?.agents?.toolApproval;
    const decision = await approvalOf(policy, server)(tool, args);
    const name = `${tool}${Constants.mcp_delimiter}${normalizeServerName(server)}`;
    if (
      decision === 'deny' ||
      (isHITLEnabled(policy) && (decision !== 'allow' || toolWatchAsks(policy, name))) ||
      askedByArguments(policy, server)(tool, args) != null
    ) {
      throw new SourceError('tool_not_free');
    }
    const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
    const raw = await invokeTool({
      req: held.req,
      server,
      config: held.setup.mcpConfig[server],
      tool,
      args,
      agentId,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (raw == null) {
      throw new SourceError('call_failed', `${tool} gave no answer`);
    }
    if (raw.isError === true) {
      const kind = KIND_OF_ERROR.exec(textOf(raw))?.[0].toLowerCase();
      throw new SourceError('call_failed', `${tool} answered an error${kind ? ` (${kind})` : ''}`);
    }
    return raw;
  }

  /**
   * One read-only process on a browser mount, from `start`: its tools and its answers are the guard's own words and the page.
   * Nobody is there to ask, so a policy that asks about a tool the mode stands on refuses the mount, unless that tool only
   * reads; a policy that refuses any of them refuses it.
   * @returns {Promise<{ tools: object[], use: (name: string, args: object, signal?: AbortSignal) => Promise<{ text: string, isError: boolean }> }>}
   */
  async function browse(server, start, hosts) {
    context ??= contextOf(person);
    const held = await context;
    const config = held?.setup.mcpConfig?.[server];
    if (config == null) {
      throw new SourceError('not_configured');
    }
    const policy = held.req.config?.endpoints?.agents?.toolApproval;
    for (const tool of MOUNT_TOOLS) {
      const decision = await approvalOf(policy, server)(tool, {});
      if (
        decision === 'deny' ||
        (decision === 'ask' && isHITLEnabled(policy) && !MOUNT_READS.has(tool))
      ) {
        throw new SourceError('tool_not_free');
      }
    }
    const command = readModeCommand(
      processMCPEnv({ options: config, user: createSafeUser(held.req.user) }),
      start,
      hosts,
    );
    if (command == null) {
      throw new SourceError('not_a_browser');
    }
    const client = new Client({ name: 'vera-initiative', version: '1' });
    readers.push(client);
    await client.connect(
      new StdioClientTransport({
        command: command.command,
        args: command.args,
        env: { ...getDefaultEnvironment(), ...command.env },
      }),
      { timeout: CALL_TIMEOUT_MS },
    );
    const { tools: listed } = await client.listTools(undefined, { timeout: CALL_TIMEOUT_MS });
    return {
      tools: listed,
      /** Ends this one process, and with it the tab it opened. */
      close: () => client.close().catch(() => {}),
      async use(name, args, signal) {
        const raw = await client.callTool({ name, arguments: args }, undefined, {
          signal,
          timeout: PAGE_TIMEOUT_MS,
        });
        return { text: textOf(raw), isError: raw.isError === true };
      },
    };
  }

  /** Ends the read-only processes, each of which closes the tab it opened. */
  async function close() {
    await Promise.all(readers.splice(0).map((client) => client.close().catch(() => {})));
  }

  return { tools, call, browse, close };
}

/**
 * The words of an answer. A server may hand a long one as a text file beside a line that only names it (OpenWA, over
 * 32 KiB): the file is then the answer.
 */
const textOf = (raw) => {
  const parts = Array.isArray(raw?.content) ? raw.content : [];
  const files = parts.flatMap(({ type, resource }) => {
    const mime = resource?.mimeType ?? '';
    if (type !== 'resource' || !(mime.startsWith('text/') || mime === 'application/json')) {
      return [];
    }
    if (typeof resource.blob === 'string') {
      return [Buffer.from(resource.blob, 'base64').toString('utf8')];
    }
    return typeof resource.text === 'string' ? [resource.text] : [];
  });
  return files.length > 0
    ? files.join('\n')
    : parts
        .filter((part) => part?.type === 'text')
        .map((part) => part.text)
        .join('\n');
};

module.exports = { MOUNT_READS, SourceError, createSession, readModeCommand, textOf };
