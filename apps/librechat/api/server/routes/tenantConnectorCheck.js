/**
 * TENANT-ONLY. Never goes upstream.
 *
 * The connector wizards' Check step: `POST /api/tenant/connectors/:server/check`. As the signed-in
 * person, over the head's own MCP connection, it answers whether a connector of the tenant works:
 *
 *   1. the connection state (connected, needs the person's OAuth sign-in, or error), from the head's own status logic
 *      (`getServerConnectionStatus`, `reinitMCPServer`): no connection logic of its own;
 *   2. `tools/list` for that person's connection (name, title, description cut to 240, `readOnly` from
 *      `annotations.readOnlyHint` or null; at most 300);
 *   3. when the body names a `tool`, that one call, and only when the rendered `endpoints.agents.toolApproval` lets it run
 *      freely: the SDK's own policy hook (`createToolPolicyHook`, deny, then ask, then allow, then the mode) is asked for
 *      `<tool>_mcp_<server>`, the name the agent sees, and anything but `allow` is refused with 400 before any connection
 *      is made. The call takes the person's `arguments` (an object of at most 8 KB) and nothing else, times out after 15
 *      seconds, and the tool's own output is NEVER returned or logged: only whether it worked and a derived `count` (the
 *      length of the first text content parsed as JSON when that is an array, else of the first array-valued property).
 *
 * The outcome is then recorded with the Settings service (`POST /v1/connections/checks/<server>`, bearer plus the signed
 * identity, audience `settings`, as `tenantSettings.js` does), which decides whether this person may record it: a 403 is
 * answered as 403, and a person who only signs in to a shared connector with their own account has the check
 * accepted and not recorded. A Settings service that is not configured, unreachable or failing does not fail the check: the
 * answer carries `recorded: false`.
 *
 * Answer: `{ ok, state: 'connected' | 'needs_sign_in' | 'error', code?, reason?, tools: [...], call?: { ok, count? } }`.
 * `code` is one of `needs_sign_in`, `not_connected`, `tool_not_free`, `call_failed`, `timeout`; `reason` is a short English
 * sentence, the client words it in the person's language by `code`. A server that is not in the person's MCP configuration
 * is 404.
 */
const express = require('express');
const { logger, getTenantId } = require('@librechat/data-schemas');
const { Permissions, PermissionTypes } = require('librechat-data-provider');
const { generateCheckAccess } = require('@librechat/api');
const { requireJwtAuth, configMiddleware } = require('~/server/middleware');
const { getMCPSetupData } = require('~/server/services/MCP');
const { REASONS, approvalOf, connect, invokeTool } = require('~/server/services/tenantMcpCall');
const { requireSection } = require('~/server/services/tenantAccess');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const db = require('~/models');

const router = express.Router();

const AUDIENCE = 'settings';
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_TOOLS = 300;
const MAX_DESCRIPTION = 240;
const MAX_ARGUMENTS_BYTES = 8 * 1024;
/** The first text of a result is parsed to count its items; a bigger one is left uncounted. */
const MAX_COUNTED_TEXT = 4 * 1024 * 1024;
const CALL_TIMEOUT_MS = 15_000;
const RECORD_TIMEOUT_MS = 10_000;

/** The same gate the neighbouring MCP routes (`routes/mcp.js`) put in front of a person's connections. */
const checkMCPUsePermissions = [
  requireSection('connections'),
  generateCheckAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permissions: [Permissions.USE],
    getRoleByName: db.getRoleByName,
  }),
];

const fail = (res, status, code, message) => res.status(status).json({ ok: false, code, message });

/** Read per request: the deployment's env, and a test flips it. */
function upstream() {
  const base = (process.env.TENANT_SETTINGS_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.TENANT_SETTINGS_API_KEY ?? '').trim();
  return base === '' || key === '' ? null : { base, key };
}

/** The body, validated: `{ tool?, arguments? }`. Anything else in it is ignored; a bad `tool` or `arguments` is refused. */
function parseBody(body) {
  const input = body != null && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const { tool } = input;
  const args = input.arguments;
  if (tool === undefined || tool === null) {
    if (args !== undefined && args !== null) {
      return { error: 'arguments need a tool' };
    }
    return { tool: null, args: null };
  }
  if (typeof tool !== 'string' || !TOOL_NAME.test(tool)) {
    return { error: 'tool is not a tool name' };
  }
  if (args === undefined || args === null) {
    return { tool, args: {} };
  }
  if (typeof args !== 'object' || Array.isArray(args)) {
    return { error: 'arguments must be an object' };
  }
  if (Buffer.byteLength(JSON.stringify(args)) > MAX_ARGUMENTS_BYTES) {
    return { error: 'arguments are over 8 KB' };
  }
  return { tool, args };
}

/**
 * The body's call and, for a server that may name the same tool two ways, the call to make when it lists the other one
 * (`otherwise: { tool, arguments }`).
 */
function parseCalls(body) {
  const first = parseBody(body);
  if (first.error || first.tool == null || body.otherwise == null) {
    return first;
  }
  const other = parseBody(body.otherwise);
  if (other.error || other.tool == null) {
    return { error: other.error ?? 'otherwise needs a tool' };
  }
  return { ...first, otherwise: { tool: other.tool, args: other.args } };
}

/** A tool of `tools/list` as the page needs it. */
function summarize(tool) {
  const item = { name: String(tool.name) };
  if (typeof tool.title === 'string' && tool.title !== '') {
    item.title = tool.title.slice(0, MAX_DESCRIPTION);
  }
  if (typeof tool.description === 'string' && tool.description !== '') {
    item.description = tool.description.slice(0, MAX_DESCRIPTION);
  }
  const hint = tool.annotations?.readOnlyHint;
  item.readOnly = typeof hint === 'boolean' ? hint : null;
  return item;
}

/** How many items a tool's answer holds: the first text content parsed as JSON, an array's length or its first array property's. */
function countOf(raw) {
  const text = Array.isArray(raw?.content)
    ? raw.content.find((part) => part?.type === 'text' && typeof part.text === 'string')?.text
    : undefined;
  if (text == null || text.length > MAX_COUNTED_TEXT) {
    return undefined;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (Array.isArray(parsed)) {
    return parsed.length;
  }
  if (parsed != null && typeof parsed === 'object') {
    const list = Object.values(parsed).find(Array.isArray);
    return list?.length;
  }
  return undefined;
}

/**
 * The one call, as the person, through the head's own `callTool`. Only whether it worked and a count come back.
 * @returns {Promise<{ call: { ok: boolean, count?: number }, code?: string, reason?: string }>}
 */
async function callOnce({ req, server, config, tool, args }) {
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  let raw;
  try {
    raw = await invokeTool({ req, server, config, tool, args, signal });
  } catch (error) {
    const timedOut =
      signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError';
    /** The error text may carry what the server said; only its class is logged. */
    logger.warn(
      `[tenant/connectors/check] call to ${server} ${timedOut ? 'timed out' : `failed: ${error?.name ?? 'Error'}`}`,
    );
    return timedOut
      ? { call: { ok: false }, code: 'timeout', reason: REASONS.timeout }
      : { call: { ok: false }, code: 'call_failed', reason: REASONS.call_failed };
  }
  if (raw == null || raw.isError === true) {
    return { call: { ok: false }, code: 'call_failed', reason: REASONS.call_failed };
  }
  const count = countOf(raw);
  return { call: count === undefined ? { ok: true } : { ok: true, count } };
}

/**
 * Records the outcome with the Settings service. Resolves to `{ status: 403, body }` when the service says this person may not
 * record it, `{ recorded: true }` when it took it, and `{ recorded: false }` for anything else (not configured, unreachable,
 * refused for another reason): the check itself stands.
 */
async function record(req, server, outcome) {
  const target = upstream();
  if (target == null) {
    return { recorded: false };
  }
  try {
    const response = await fetch(
      `${target.base}/v1/connections/checks/${encodeURIComponent(server)}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${target.key}`,
          ...identityHeaders(req.user, { aud: AUDIENCE }),
          'content-type': 'application/json',
        },
        body: JSON.stringify(outcome),
        signal: AbortSignal.timeout(RECORD_TIMEOUT_MS),
      },
    );
    if (response.status === 403) {
      let body;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      return {
        status: 403,
        body:
          body != null && typeof body === 'object' && body.ok === false
            ? body
            : { ok: false, code: 'forbidden', message: 'you may not record this check' },
      };
    }
    if (!response.ok) {
      logger.warn(
        `[tenant/connectors/check] the Settings service answered ${response.status} for ${server}`,
      );
      return { recorded: false };
    }
    let answered = null;
    try {
      answered = await response.json();
    } catch {
      answered = null;
    }
    return { recorded: answered?.recorded !== false };
  } catch (error) {
    logger.warn(
      `[tenant/connectors/check] the Settings service is unreachable: ${error?.name ?? 'Error'}`,
    );
    return { recorded: false };
  }
}

router.post(
  '/:server/check',
  requireJwtAuth,
  express.json({ limit: '32kb' }),
  configMiddleware,
  ...checkMCPUsePermissions,
  async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const server = req.params.server;
    try {
      const user = req.user;
      if (!user?.id) {
        return fail(res, 401, 'unauthorized', 'User not authenticated');
      }
      if (!SERVER_NAME.test(server)) {
        return fail(res, 404, 'not_found', 'not found');
      }
      const parsed = parseCalls(req.body);
      if (parsed.error) {
        return fail(res, 400, 'bad_request', parsed.error);
      }
      const setup = await getMCPSetupData(user.id, {
        role: user.role,
        tenantId: getTenantId(),
        appConfig: req.config,
      });
      const config = setup.mcpConfig?.[server];
      if (!config) {
        return fail(res, 404, 'not_found', `MCP server '${server}' not found in configuration`);
      }
      const decide = approvalOf(req.config?.endpoints?.agents?.toolApproval, server);
      for (const each of parsed.tool != null ? [parsed, parsed.otherwise] : []) {
        if (each != null && (await decide(each.tool, each.args)) !== 'allow') {
          return fail(res, 400, 'tool_not_free', REASONS.tool_not_free);
        }
      }

      const connection = await connect({ req, server, setup });
      const answer = { ok: false, state: connection.state, tools: [] };
      const outcome = { ok: false };
      if (connection.state !== 'connected') {
        answer.code = connection.code;
        answer.reason = connection.reason;
        outcome.code = connection.code;
        outcome.reason = connection.reason;
      } else {
        const listed = connection.tools.filter((tool) => typeof tool?.name === 'string');
        answer.tools = listed.slice(0, MAX_TOOLS).map(summarize);
        const decisions = await Promise.all(listed.map((tool) => decide(tool.name)));
        outcome.tools = listed.length;
        outcome.asks = decisions.filter((decision) => decision !== 'allow').length;
        answer.ok = true;
        outcome.ok = true;
        if (parsed.tool != null) {
          const has = (name) => listed.some((tool) => tool.name === name);
          const { tool, args } =
            !has(parsed.tool) && parsed.otherwise != null && has(parsed.otherwise.tool)
              ? parsed.otherwise
              : parsed;
          if (!has(tool)) {
            answer.call = { ok: false };
            answer.code = 'call_failed';
            answer.reason = REASONS.unknown_tool;
          } else {
            const called = await callOnce({
              req,
              server,
              config,
              tool,
              args,
            });
            answer.call = called.call;
            if (called.code) {
              answer.code = called.code;
              answer.reason = called.reason;
            }
          }
          answer.ok = answer.call.ok;
          outcome.ok = answer.call.ok;
          outcome.call = answer.call;
          if (answer.code) {
            outcome.code = answer.code;
            outcome.reason = answer.reason;
          }
        }
      }
      logger.info(
        `[tenant/connectors/check] ${server}: ${answer.state}, ${answer.tools.length} tools listed${
          parsed.tool != null ? `, call ${answer.call?.ok ? 'ok' : 'failed'}` : ''
        }`,
      );

      const recorded = await record(req, server, outcome);
      if (recorded.status === 403) {
        return res.status(403).json(recorded.body);
      }
      return res.json(recorded.recorded === false ? { ...answer, recorded: false } : answer);
    } catch (error) {
      logger.error(`[tenant/connectors/check] ${server} failed: ${error?.name ?? 'Error'}`);
      return fail(res, 500, 'internal', 'the check failed');
    }
  },
);

/** A body that is too big or not JSON is the caller's, not a server error. */
router.use((error, _req, res, next) => {
  if (error?.type === 'entity.too.large') {
    return fail(res, 400, 'bad_request', 'the body is too big');
  }
  if (error?.type === 'entity.parse.failed') {
    return fail(res, 400, 'bad_request', 'the body is not JSON');
  }
  return next(error);
});

module.exports = router;
