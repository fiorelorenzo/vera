/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/machines.md ("Machines: the connectors").
 *
 * The connectors a connected machine's person has in Vera, served to the machine's coding agents through the relay
 * (`routes/machinesRemote.js`, `GET /connectors` and `POST /connectors/<name>/mcp`). Vera is the one source: the person adds, signs in to and
 * removes a connector in Vera, and the machine's `vera` client writes each one into the agents under the same name.
 *
 * Which connectors a person has is the Settings service's answer (`GET /v1/machine/connectors`, `src/services/settings/machine-connectors.mjs`: the
 * servers of the tenant file that are not the installation's own services, that the person reaches, and that a voice of theirs mounts, each with
 * those voices, whether each works for a client, and what each says of the connector's tools). It is asked on EVERY call, for the signed identity
 * of the person the machine's key names, so a connector removed or a role changed takes effect at once, and it is the head's own connection that
 * does the work: `tools/list` and `tools/call` go over the head's MCP connection AS THE PERSON (`tenantMcpCall.js`), so an http connector, one that
 * runs in the head's image and one each person signs in to with their own account all work the same way, and no credential of a connector ever
 * leaves the head.
 *
 * The MCP endpoint is Streamable HTTP, stateless, JSON answers only: `initialize`, `ping`, `tools/list`, `tools/call`, and the notifications a client
 * sends (accepted, nothing more). A tool none of the person's voices holds (its denylist, or an allowlist that leaves it out), or that the head's
 * tool policy denies outright (`approval.deny`), is neither listed nor callable. The head's approval cards are not asked here: on a machine the
 * coding agent's own permission prompt confirms what it is about to do.
 */
const { logger, getTenantId } = require('@librechat/data-schemas');
const {
  getAppConfigOptionsFromUser,
  isToolHiddenFromModel,
  withTenantCall,
  toolWords,
} = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');
const { getMCPSetupData } = require('~/server/services/MCP');
const { fetchAgain } = require('~/server/services/relayPipe');
const { recordCall } = require('~/server/services/machines');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const { holdTeamConnectors } = require('~/server/services/teamConnectors');
const { User } = require('~/db/models');
const {
  REASONS,
  approvalOf,
  askedByArguments,
  connect,
  invokeTool,
  isSignInError,
} = require('~/server/services/tenantMcpCall');

const AUDIENCE = 'settings';
const SETTINGS_TIMEOUT_MS = 10_000;
/** A tool of a connector may take its time (a search, a report): the agent's own limits apply above this. */
const CALL_TIMEOUT_MS = 120_000;
/** The protocol versions this endpoint speaks; a client that asks for one of them gets it, any other gets the newest. */
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SERVER_VERSION = '1';

const RPC = Object.freeze({
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unavailable: -32000,
});

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const failure = (id, code, message) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
});
const toolError = (text) => ({ isError: true, content: [{ type: 'text', text }] });

/** The Settings service's address and key, read per call (the deployment's env, and a spec flips it), or null when the install has none. */
function settingsTarget() {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

/**
 * Whether a tool of the connector is held by at least one voice of the person that mounts it: the rule of `holdsTool` in
 * `src/services/settings/machine-connectors.mjs` (a voice's allowlist for the server, which names tool keys `<tool>_mcp_<server>`, wins over its
 * denylist, which names bare tool names and also covers the same words written another way). A spec holds the two to the same vectors.
 */
function holdsTool(entry, tool) {
  const words = toolWords(tool);
  return entry.voices.some((voice) =>
    Array.isArray(voice.keep)
      ? voice.keep.includes(`${tool}_mcp_${entry.name}`) || voice.keep.includes(tool)
      : !(voice.deny ?? []).some((denied) => denied === tool || toolWords(denied) === words),
  );
}

/**
 * The person's connectors as the Settings service names them: `{ connectors: [{ name, voices }] }`, or the refusal for a service that is not
 * configured or does not answer (`{ status, code }`).
 */
async function connectorsOf(user, machine) {
  const target = settingsTarget();
  if (target === null) {
    return { status: 404, code: 'CONNECTORS_NOT_CONFIGURED' };
  }
  const identity = identityHeaders(user, { aud: AUDIENCE });
  if (Object.keys(identity).length === 0) {
    logger.error('[machines] the Settings identity cannot be signed (the identity key)');
    return { status: 503, code: 'CONNECTORS_UNAVAILABLE' };
  }
  try {
    const url = `${target.base}/v1/machine/connectors?machineId=${encodeURIComponent(machine.id)}`;
    const answer = await fetchAgain(url, {
      headers: { authorization: `Bearer ${target.key}`, ...identity },
      redirect: 'error',
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    });
    const body = answer.ok ? await answer.json() : null;
    if (!answer.ok || !Array.isArray(body?.connectors)) {
      logger.warn(`[machines] the Settings service answered ${answer.status} to the connectors`);
      return { status: 502, code: 'CONNECTORS_UNAVAILABLE' };
    }
    return { connectors: body.connectors };
  } catch (error) {
    logger.warn(
      `[machines] the Settings service did not answer the connectors: ${error?.name ?? 'Error'}`,
    );
    return { status: 502, code: 'CONNECTORS_UNAVAILABLE' };
  }
}

/** The person as the head's MCP connections know them (id, role, email...), read from the database, or null when they no longer exist. */
async function personOf(user) {
  const found = await User.findById(user.id)
    .select('email role name username provider tenantId idOnTheSource')
    .lean();
  if (!found) {
    return null;
  }
  const person = { ...found, id: String(found._id) };
  await holdTeamConnectors(person);
  return person;
}

/** What the head's MCP helpers take for this person: `{ req: { user, config }, setup }`, or null when the person is gone. */
async function contextOf(user) {
  const person = await personOf(user);
  if (person === null) {
    return null;
  }
  const config = await getAppConfig(getAppConfigOptionsFromUser(person));
  const setup = await getMCPSetupData(person.id, {
    role: person.role,
    tenantId: getTenantId(),
    appConfig: config,
  });
  return { req: { user: person, config }, setup };
}

/**
 * The person's connectors as a machine's client reads them: `{ connectors: [{ name, title, voices: [{ id, label, client }] }] }`, only the ones
 * the head has (a connector the tenant file names that the head has not applied yet is not offered), or `{ status, code }`.
 */
async function listFor(user, machine) {
  const asked = await connectorsOf(user, machine);
  if (!asked.connectors) {
    return asked;
  }
  const context = await contextOf(user);
  if (context === null) {
    return { status: 401, code: 'MACHINE_KEY_INVALID' };
  }
  const connectors = asked.connectors
    .filter((entry) => context.setup.mcpConfig?.[entry.name] != null)
    .map((entry) => ({
      name: entry.name,
      title: context.setup.mcpConfig[entry.name].title || entry.name,
      voices: entry.voices.map(({ id, label, client }) => ({ id, label, client: client ?? null })),
    }));
  return { connectors };
}

/** The MCP shape of a tool of `tools/list`: what an agent needs to call it, nothing of the head's own bookkeeping. */
function toMcpTool(tool) {
  return {
    name: String(tool.name),
    ...(typeof tool.title === 'string' && tool.title !== '' ? { title: tool.title } : {}),
    ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
    inputSchema:
      tool.inputSchema != null && typeof tool.inputSchema === 'object'
        ? tool.inputSchema
        : { type: 'object', properties: {} },
    ...(tool.outputSchema != null && typeof tool.outputSchema === 'object'
      ? { outputSchema: tool.outputSchema }
      : {}),
    ...(tool.annotations != null && typeof tool.annotations === 'object'
      ? { annotations: tool.annotations }
      : {}),
  };
}

/** What the tool policy (`endpoints.agents.toolApproval`) refuses outright for a tool of this connector: `deny` is a block whatever the mode, `ask` is the agent's own prompt here. */
function deniedByPolicy(context, server) {
  const decide = approvalOf(context.req.config?.endpoints?.agents?.toolApproval, server);
  return async (tool) => (await decide(tool)) === 'deny';
}

async function toolsList({ id, user, entry, context }) {
  const connected = await connect({ req: context.req, server: entry.name, setup: context.setup });
  if (connected.state !== 'connected') {
    return failure(id, RPC.unavailable, connected.reason);
  }
  const denied = deniedByPolicy(context, entry.name);
  /** A tool a server keeps for the application (`_meta.ui.visibility`) is no agent's, on a machine as in the chat. */
  const held = connected.tools.filter(
    (tool) =>
      typeof tool?.name === 'string' && !isToolHiddenFromModel(tool) && holdsTool(entry, tool.name),
  );
  const refused = await Promise.all(held.map((tool) => denied(tool.name)));
  const tools = held.filter((_tool, index) => !refused[index]).map(toMcpTool);
  logger.info(`[machines] ${entry.name}: ${tools.length} tools listed for a machine of ${user.id}`);
  return ok(id, { tools });
}

async function toolsCall({ id, params, user, machine, entry, context }) {
  const { name: tool, arguments: args } = params ?? {};
  if (typeof tool !== 'string' || tool === '' || tool.length > 128) {
    return failure(id, RPC.invalidParams, 'a tool call names a tool');
  }
  if (args != null && (typeof args !== 'object' || Array.isArray(args))) {
    return failure(id, RPC.invalidParams, 'the arguments of a tool call are an object');
  }
  const note = (result) => recordCall({ user, machine, server: entry.name, tool, result });
  if (!holdsTool(entry, tool) || (await deniedByPolicy(context, entry.name)(tool))) {
    await note('refused');
    return failure(id, RPC.invalidParams, `Unknown tool: ${tool}`);
  }
  /** A machine has no card to answer, and its agent's own prompt is not this head's approval: a call that is not one of the tool's listed reads is refused, not asked. */
  const asked = askedByArguments(context.req.config?.endpoints?.agents?.toolApproval, entry.name)(
    tool,
    args,
  );
  if (asked != null) {
    await note('refused');
    return failure(
      id,
      RPC.invalidParams,
      `${tool}: this call ${
        asked === 'notARead'
          ? 'is not one of the reads the tenant listed for this connector'
          : 'is one the tenant listed as not to be taken back'
      }, and a connected machine cannot ask for approval`,
    );
  }
  const config = context.setup.mcpConfig?.[entry.name];
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  let raw;
  try {
    raw = await withTenantCall({ machineId: machine.id }, () =>
      invokeTool({
        req: context.req,
        server: entry.name,
        config,
        tool,
        args: args ?? {},
        signal,
      }),
    );
  } catch (error) {
    const timedOut =
      signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError';
    /** What the server said is the person's business, not the log's: only the class of the failure is kept. */
    logger.warn(
      `[machines] ${entry.name}: a call from machine ${machine.id} ${timedOut ? 'timed out' : `failed: ${error?.name ?? 'Error'}`}`,
    );
    await note(timedOut ? 'timeout' : 'error');
    if (isSignInError(error)) {
      return ok(id, toolError(REASONS.needs_sign_in));
    }
    return ok(id, toolError(timedOut ? REASONS.timeout : REASONS.call_failed));
  }
  logger.info(`[machines] ${entry.name}: ${tool} called for machine ${machine.id}`);
  await note(raw == null || raw.isError === true ? 'error' : 'ok');
  if (raw == null) {
    return ok(id, toolError(REASONS.call_failed));
  }
  return ok(id, {
    content: Array.isArray(raw.content) ? raw.content : [],
    ...(raw.structuredContent != null ? { structuredContent: raw.structuredContent } : {}),
    ...(raw.isError === true ? { isError: true } : {}),
  });
}

/**
 * One JSON-RPC message of a machine to the connector `entry`: its answer, or null for a notification (the caller answers 202).
 * @param {{ message: unknown, user: { id: string }, machine: { id: string }, entry: { name: string, voices: object[] }, context: object }} call
 */
async function handleMessage({ message, user, machine, entry, context }) {
  if (
    message === null ||
    typeof message !== 'object' ||
    Array.isArray(message) ||
    message.jsonrpc !== '2.0'
  ) {
    return failure(null, RPC.invalidRequest, 'not a JSON-RPC 2.0 message');
  }
  const { id, method, params } = message;
  if (typeof method !== 'string') {
    /** A response to something a server asked: this one asks nothing. */
    return id === undefined ? null : failure(id, RPC.invalidRequest, 'a request has a method');
  }
  if (id === undefined || id === null) {
    return null;
  }
  try {
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        return ok(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: entry.name, version: SERVER_VERSION },
        });
      }
      case 'ping':
        return ok(id, {});
      case 'tools/list':
        return await toolsList({ id, user, entry, context });
      case 'tools/call':
        return await toolsCall({ id, params, user, machine, entry, context });
      default:
        return failure(id, RPC.methodNotFound, `Method not found: ${method}`);
    }
  } catch (error) {
    logger.error(`[machines] ${entry.name}: ${method} failed: ${error?.name ?? 'Error'}`);
    return failure(id, RPC.internal, 'the connector could not be reached');
  }
}

/**
 * A machine's POST to `/connectors/<name>/mcp`, after its key, its `connectors` flag and the person's section were checked: `{ status, body }`
 * (`body` null for a 202). 404 for a connector the person does not have, whatever the reason (the same answer for one that does not exist).
 * @param {{ user: { id: string, email: string }, machine: { id: string }, name: string, payload: unknown }} request
 */
async function handleMcp({ user, machine, name, payload }) {
  const asked = await connectorsOf(user, machine);
  if (!asked.connectors) {
    return { status: asked.status, body: { code: asked.code } };
  }
  const entry = asked.connectors.find((candidate) => candidate.name === name);
  if (!entry) {
    return { status: 404, body: { code: 'NOT_FOUND' } };
  }
  const context = await contextOf(user);
  if (context === null) {
    return { status: 401, body: { code: 'MACHINE_KEY_INVALID' } };
  }
  if (context.setup.mcpConfig?.[name] == null) {
    return { status: 404, body: { code: 'NOT_FOUND' } };
  }
  const messages = Array.isArray(payload) ? payload : [payload];
  if (messages.length === 0 || messages.length > 32) {
    return {
      status: 400,
      body: failure(null, RPC.invalidRequest, 'a batch holds 1 to 32 messages'),
    };
  }
  const answers = (
    await Promise.all(
      messages.map((message) => handleMessage({ message, user, machine, entry, context })),
    )
  ).filter((answer) => answer !== null);
  if (answers.length === 0) {
    return { status: 202, body: null };
  }
  return { status: 200, body: Array.isArray(payload) ? answers : answers[0] };
}

module.exports = {
  RPC,
  PROTOCOL_VERSIONS,
  failure,
  holdsTool,
  listFor,
  handleMcp,
  contextOf,
};
