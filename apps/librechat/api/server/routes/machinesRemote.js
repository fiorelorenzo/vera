const http = require('node:http');
const express = require('express');
const { logger, runInTenant } = require('@librechat/data-schemas');
const { pipeToUpstream } = require('~/server/services/relayPipe');
const tenantAccess = require('~/server/services/tenantAccess');
const tenantEscalation = require('~/server/services/TenantEscalationClient');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const machines = require('~/server/services/machines');
const { createMachineProjects } = require('./machinesRemoteProjects');
const { withdrawAsks } = require('~/server/services/machineAsks');
const {
  pairAddressLimiter,
  pairTicketLimiter,
  pollAddressLimiter,
  pollTokenLimiter,
} = require('~/server/middleware/limiters/machinePairLimiters');

/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/machines.md ("Machines: pairing and the relay").
 *
 * Everything a person's machine calls on the head's own origin, with no session, under `/api/machines/remote`:
 *
 *   POST /pair        { ticket, hostname, os, agents } ask to be connected: answers { code, pollToken }
 *   POST /pair/poll   { pollToken, rotationToken? } pending, refused, expired, or, once, { key, machineId, base }
 *   POST /rotate      { rotationToken } after the person rotated the key: { key }, until a key so given is used
 *   POST /status      { clientVersion, lastSyncAt, agents, skills, revision, hooks } or { disconnected: true } (a key; a revoked one only for the last)
 *   GET  /settings    { receives, hooks: { <hook id>: boolean }, hookSettings } what the machine is to be sent, which of the product's hooks are on for it, and the person's hook settings (null when none), applied by the client at every sync (a key)
 *   POST /settings/adopt  { hookSettings } a machine's own hooks.json, stored only when the person has no hook settings: { adopted } (a key)
 *   code/<op>                     the runner of a machine, to Vera Code, on a switch that is off until turned on (a key, `codeRunner.js`)
 *   models/anthropic|openai/...   a Vera Code run's model calls (a run token, `codeModels.js`)
 *   run/secrets|leases...         the key a Vera Code run leases to push, as `vera-lease` asks for it (a run token, `codeLease.js`)
 *   memory/mcp/ and memory/v1/default/banks/...   to the memory gate, as the head, for the person's bank (a key)
 *   skills/v1/library/...                          to the skills service, as the person and as this machine's agent (a key)
 *   skills/bundle                                  this machine's whole view of the library in one answer, with an ETag (a key)
 *   skills/mcp                                     the `skills` MCP server of the skills service, as this machine's agent (a key)
 *   browser, browser/<profile>/json/... and browser/<profile>/devtools/...   the person's browser profiles through the broker, HTTP and WebSocket, for the machine's coding agents (a key and `browser.use`)
 *   browser/<profile>/handoff   POST { reason, steps?, page?, timeoutMin? } asks the person to take the profile's screen (a gate, pushed to their phone), GET says whether it is still open, DELETE closes the one this machine opened (a key and `browser.use`)
 *   connectors, connectors/<name>/mcp               the connectors the person has in Vera, listed and served as MCP servers to the machine's coding agents (a key and the `connectors` flag)
 *   ask, ask/<id>                                   POST { question, options?, context?, expiresMin? } asks the person (a gate, pushed to their phone): { id, deadline }; GET: { status, answer, deadline, now } (a key)
 *   notify                                          POST { title, class?, link? } one push to the person's devices (a key)
 *   artifacts, artifacts/<id>                       GET lists or reads, POST publishes: the artifacts service, as the person (a key)
 *   projects, projects/<id>/file                    POST finds or makes a project for a folder import, PUT writes one file of it (a key and the `connectors` flag)
 *   secrets                                         GET: the names of the keys granted to this machine for its person (a key)
 *   secrets/asks/<id>                               GET: where the question about a key that asks first stands (a key)
 *   secrets/<name>                                  GET: { name, type, path, value, lease } of a key granted to this machine and person, `Cache-Control: no-store`, never logged; PUT { value, note?, type?, path? }: sets a value, from a machine whose person holds `secrets.write`, and grants a new name to this machine (a key)
 *   secrets/<name>/lease                            POST { ttlSec? }: a short lease on a key granted to this machine and person, from the secrets broker, with the value it hands back: { name, type, path, value, lease: { id, expiresAt } } (a key)
 *   secrets/leases/<id>                             DELETE: the machine gives a lease back when the command that read the key has ended (a key)
 *
 * A key (`vm_` and 64 hex, handed over once at the end of a pairing) is the only credential on the last four. The relay looks its hash
 * up on every call, so a removed machine is refused from that moment. It relays an explicit list of paths and nothing else (a 404 for
 * the rest, before the key is even looked at), and it builds the upstream request from scratch: the caller's cookies, authorization
 * and identity headers never travel, and the upstream sees only the head's own credentials plus the person and the machine the key
 * names. Mounted before the body parsers (`index.js`): a body is piped as bytes and an answer may be an event stream.
 */
const router = express.Router();

const KEY_HEADER = /^Bearer (vm_[a-f0-9]{64})$/;
const TICKET = /^vt_[a-f0-9]{64}$/;
const POLL_TOKEN = /^vp_[a-f0-9]{64}$/;
const AGENT_HEADER = /^[a-z0-9-]{1,32}$/;
const SEGMENT = '[A-Za-z0-9][A-Za-z0-9_.-]{0,127}';
const SKILL_NAME = '[a-z][a-z0-9]*(?:-[a-z0-9]+){0,5}';
const MEMORY_MCP = new RegExp(`^/memory/mcp(?:/${SEGMENT})?/?$`);
const MEMORY_BANK = new RegExp(`^/memory/v1/default/banks/${SEGMENT}(/.*)?$`);
const RELAYED_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE']);
const AUDIENCE = 'skills';
const JSON_LIMIT = '16kb';
/** The most the skills service reads of a body: a skill's whole folder (`MAX_FOLDER_BODY` in `src/services/skills/http-util.mjs`; its other routes stop earlier on their own), and the memory gate reads this (`MAX_BODY` in `src/services/memory-gate/gate.mjs`). */
const SKILLS_MAX_BODY_BYTES = 6_000_000;
const MEMORY_MAX_BODY_BYTES = 10 * 1024 * 1024;
const HISTORY_TIMEOUT_MS = 30_000;
/** `recheckMs`: how often a relayed stream asks again whether its machine stands (a spec lowers it). */
const options = { recheckMs: 30_000 };

/** The library's routes by what a machine must receive to use them. The one with a capture is a machine's notes: its id is the machine's. */
const LIBRARY_ROUTES = [
  [/^\/skills$/, 'skills'],
  [new RegExp(`^/skills/${SKILL_NAME}(?:/edit)?$`), 'skills'],
  [/^\/history$/, 'skills'],
  [/^\/undo$/, 'skills'],
  [/^\/rules$/, 'rules'],
  [/^\/rules\/(?:profile|rules|writing)\.md$/, 'rules'],
  [/^\/machines\/([a-z0-9][a-z0-9-]{0,39})\/notes$/, 'rules'],
  [/^\/proposals$/, 'rules'],
  [/^\/proposals\/[a-f0-9]{12}$/, 'rules'],
];
const LIBRARY_QUERY = new Set(['name', 'limit', 'state']);
/** The bundle and the MCP server serve skills and rules: a machine given either may use them, and the skills service leaves out the rest. */
const MACHINE_VIEW_NEEDS = ['skills', 'rules'];

/**
 * Where a relayed request goes, or null for a path that is not on the list: `{ to: 'memory', path: (bank) => string, needs }` or
 * `{ to: 'skills', path: string, needs, notesOf?, machineView? }`. `needs` is what the machine must receive to use the path (a list means
 * any of them); `notesOf` is the machine whose notes the path names, which the caller checks is the machine of the key. `machineView` marks
 * the two paths that are answered for the machine as a whole (its bundle and its MCP server): the relay tells the skills service what the
 * machine receives, and the bundle may be answered 304 to the caller's `if-none-match`.
 */
function relayTarget(url) {
  const queryAt = url.indexOf('?');
  const path = queryAt === -1 ? url : url.slice(0, queryAt);
  const query = queryAt === -1 ? '' : url.slice(queryAt);
  if (path.split('/').some((part) => part === '..' || part === '.') || path.includes('\\')) {
    return null;
  }
  if (MEMORY_MCP.test(path)) {
    return { to: 'memory', path: (bank) => `/mcp/${bank}/${query}`, needs: 'memory' };
  }
  const bankMatch = MEMORY_BANK.exec(path);
  if (bankMatch) {
    return {
      to: 'memory',
      path: (bank) => `/v1/default/banks/${bank}${bankMatch[1] ?? ''}${query}`,
      needs: 'memory',
    };
  }
  if (path === '/skills/bundle') {
    return {
      to: 'skills',
      path: '/v1/library/bundle',
      needs: MACHINE_VIEW_NEEDS,
      machineView: true,
      conditional: true,
    };
  }
  if (path === '/skills/mcp' || path === '/skills/mcp/') {
    return { to: 'skills', path: '/v1/library/mcp', needs: MACHINE_VIEW_NEEDS, machineView: true };
  }
  const prefix = '/skills/v1/library';
  if (!path.startsWith(`${prefix}/`)) {
    return null;
  }
  const rest = path.slice(prefix.length);
  for (const [pattern, needs] of LIBRARY_ROUTES) {
    const found = pattern.exec(rest);
    if (found) {
      const kept = new URLSearchParams();
      for (const [name, value] of new URLSearchParams(query)) {
        if (LIBRARY_QUERY.has(name)) {
          kept.append(name, value);
        }
      }
      return {
        to: 'skills',
        path: `/v1/library${rest}${kept.size > 0 ? `?${kept}` : ''}`,
        needs,
        ...(rest === '/history' ? { history: true } : {}),
        ...(found[1] ? { notesOf: found[1] } : {}),
      };
    }
  }
  return null;
}

const send = (res, status, body) => res.status(status).json(body);

/** The origin of an upstream from an environment variable, or null when it is not set or not a URL. */
function originFrom(name) {
  try {
    return new URL((process.env[name] ?? '').trim());
  } catch {
    return null;
  }
}

/** The address the machine reaches this relay on: the install's own (`DOMAIN_CLIENT`), else the one the request came in on. */
function baseOf(req) {
  const configured = (process.env.DOMAIN_CLIENT ?? '').trim().replace(/\/+$/, '');
  return `${configured || `${req.protocol}://${req.get('host')}`}/api/machines/remote`;
}

// ----- pairing: a ticket is the credential, never a session --------------------------------------------------------------------------

const jsonBody = express.json({ limit: JSON_LIMIT });
const bodyError = (error, _req, res, next) => {
  if (error?.type === 'entity.too.large') {
    return send(res, 413, { code: 'BODY_TOO_LARGE' });
  }
  if (error?.type === 'entity.parse.failed') {
    return send(res, 400, { code: 'INVALID_BODY' });
  }
  return next(error);
};

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.post(
  '/pair',
  pairAddressLimiter,
  jsonBody,
  bodyError,
  pairTicketLimiter,
  async (req, res) => {
    const { ticket } = req.body ?? {};
    const hostname = machines.cleanText(req.body?.hostname);
    const os = machines.cleanText(req.body?.os, 64);
    const agents = machines.parseAgents(req.body?.agents);
    if (typeof ticket !== 'string' || !TICKET.test(ticket) || !hostname || !os || agents === null) {
      return send(res, 400, { code: 'INVALID_PAIRING_REQUEST' });
    }
    try {
      const asked = await machines.requestPairing({ ticket, hostname, os, agents });
      return asked ? res.json(asked) : send(res, 404, { code: 'TICKET_INVALID' });
    } catch (error) {
      logger.error(`[machines] could not take a pairing request: ${error.message}`);
      return send(res, 500, { code: 'MACHINES_UNAVAILABLE' });
    }
  },
);

router.post(
  '/pair/poll',
  pollAddressLimiter,
  jsonBody,
  bodyError,
  pollTokenLimiter,
  async (req, res) => {
    const { pollToken } = req.body ?? {};
    if (typeof pollToken !== 'string' || !POLL_TOKEN.test(pollToken)) {
      return send(res, 400, { code: 'INVALID_POLL_TOKEN' });
    }
    try {
      const answer = await machines.pollPairing(pollToken, req.body?.rotationToken);
      return res.json(answer.key ? { ...answer, base: baseOf(req) } : answer);
    } catch (error) {
      logger.error(`[machines] could not answer a pairing poll: ${error.message}`);
      return send(res, 500, { code: 'MACHINES_UNAVAILABLE' });
    }
  },
);

/** A machine whose key was rotated collects the next one here: its rotation token is the credential, never the old key. */
router.post('/rotate', pollAddressLimiter, jsonBody, bodyError, async (req, res) => {
  try {
    const key = await machines.collectKey(req.body?.rotationToken);
    return key ? send(res, 200, { key }) : send(res, 409, { code: 'NO_ROTATION' });
  } catch (error) {
    logger.error(`[machines] could not give a rotated key: ${error.message}`);
    return send(res, 500, { code: 'MACHINES_UNAVAILABLE' });
  }
});

// ----- the relay: a machine key is the credential ------------------------------------------------------------------------------------

/** Headers the upstream is given from the caller's request, by name: the body's description and what MCP's transport needs. */
const CALLER_HEADERS = [
  'content-type',
  'content-length',
  'accept',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
];

/** The one header more the bundle takes from the caller: its ETag, so an unchanged library is answered without a body. */
const CONDITIONAL_HEADERS = ['if-none-match'];

function callerHeaders(incoming, { conditional = false } = {}) {
  const headers = {};
  for (const name of conditional ? [...CALLER_HEADERS, ...CONDITIONAL_HEADERS] : CALLER_HEADERS) {
    if (incoming[name] !== undefined) {
      headers[name] = incoming[name];
    }
  }
  /** No compression: an event stream must not wait for a block to fill. */
  headers['accept-encoding'] = 'identity';
  return headers;
}

/** 410 and not 401: a client takes a 401 for a machine disconnected in Vera and removes everything it set up. */
const KEY_ENDED = {
  status: 410,
  code: 'MACHINE_KEY_ENDED',
  message:
    "This machine's key ended after 90 days without use: pair the machine again, from Connections, Machines in Vera.",
};

/** The machine and person a key header names, or the refusal for it: `{ found }` or `{ status, code }`. */
async function lookupKey(header, options) {
  const match = KEY_HEADER.exec(header ?? '');
  if (!match) {
    return { status: 401, code: 'MACHINE_KEY_REQUIRED' };
  }
  let found;
  try {
    found = await machines.authenticateKey(match[1], options);
  } catch (error) {
    logger.error(`[machines] could not look a key up: ${error.message}`);
    return { status: 500, code: 'MACHINES_UNAVAILABLE' };
  }
  if (!found) {
    return { status: 401, code: 'MACHINE_KEY_INVALID' };
  }
  if (found.ended && !options?.allowEnded) {
    return KEY_ENDED;
  }
  /** A service of the profile the person switched off for this machine. */
  const state = options?.door ? found.machine.doors?.[options.door] : undefined;
  if (options?.door && (options.optIn ? state !== true : state === false)) {
    return { status: 403, code: 'NOT_RECEIVED', needs: options.door };
  }
  return { found };
}

/** The machine and person a request's key names, answering 401 itself when it names none. */
async function authenticate(req, res, options) {
  const looked = await lookupKey(req.headers.authorization, options);
  if (!looked.found) {
    send(res, looked.status, {
      code: looked.code,
      ...(looked.needs ? { needs: looked.needs } : {}),
      ...(looked.message ? { message: looked.message } : {}),
    });
    return null;
  }
  return looked.found;
}

router.post('/status', async (req, res, next) => {
  /** A revoked or ended key still reaches here, for the cleanup report only (checked once the body is read). */
  const found = await authenticate(req, res, { allowRevoked: true, allowEnded: true });
  if (!found) {
    return undefined;
  }
  req.machine = found.machine;
  req.keyEnded = found.ended === true;
  req.personOfMachine = found.user;
  return next();
});
router.post('/status', jsonBody, bodyError, async (req, res) => {
  if (req.machine.revokedAt && req.body?.disconnected !== true) {
    return send(res, 401, { code: 'MACHINE_KEY_INVALID' });
  }
  if (req.keyEnded && req.body?.disconnected !== true) {
    const { status, ...refusal } = KEY_ENDED;
    return send(res, status, refusal);
  }
  try {
    const saved = await machines.recordStatus(req.machine, req.body ?? {});
    if (saved && req.body?.disconnected === true) {
      await withdrawAsks(req.personOfMachine, req.machine.id);
      await require('./codeRunner').forgetRunner(req.personOfMachine, req.machine.id);
    }
    return saved ? send(res, 200, { ok: true }) : send(res, 400, { code: 'INVALID_STATUS' });
  } catch (error) {
    logger.error(`[machines] could not record a status: ${error.message}`);
    return send(res, 500, { code: 'MACHINES_UNAVAILABLE' });
  }
});

// ----- the person's browser profiles: full control from a machine (tenant-only) --------------------------------------------

const REMOTE_PREFIX = '/api/machines/remote';
const BROWSER_PREFIX = `${REMOTE_PREFIX}/browser`;
const BROWSER_PROFILE = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const TARGET_ID = '[A-Za-z0-9_-]{1,64}';
/** What a machine may ask of a profile: Chrome's DevTools HTTP endpoints and the two WebSocket doors, nothing else of its port. */
const BROWSER_PATH = new RegExp(
  `^/(${BROWSER_PROFILE})/(json(?:/(?:version|list|new|(?:close|activate)/${TARGET_ID}))?|devtools/(?:browser|page)/${TARGET_ID})$`,
);
const BROWSER_DOOR = { door: 'browser' };
const SECRETS_DOOR = { door: 'secrets' };
/** A runner takes work on the machine, so it is off until the person switches it on. */
const CODE_DOOR = { door: 'code', optIn: true };
const BROWSER_METHODS = new Set(['GET', 'PUT', 'POST']);
const BROWSER_TIMEOUT_MS = 30_000;
const BROWSER_MAX_BYTES = 8 * 1024 * 1024;
const BROKER_AUDIENCE = 'browser-broker';
const LIVE_AUDIENCE = 'browser-live';

/** `{ profile, rest, query, socket }` for the part of a URL after `/browser`, or null for one that is not on the list. */
function browserTarget(url) {
  const queryAt = url.indexOf('?');
  const path = queryAt === -1 ? url : url.slice(0, queryAt);
  const found = BROWSER_PATH.exec(path);
  if (!found) {
    return null;
  }
  return {
    profile: found[1],
    rest: found[2],
    query: queryAt === -1 ? '' : url.slice(queryAt),
    socket: found[2].startsWith('devtools/'),
  };
}

/** The live service, the broker and the shared key, or null when the install names any of them. */
function browserConfig() {
  const live = originFrom('TENANT_BROWSER_LIVE_URL');
  const broker = originFrom('TENANT_BROWSER_BROKER_URL');
  const key = (process.env.BROWSER_GATE_KEY ?? '').trim();
  return live && broker && key !== '' ? { live, broker, key } : null;
}

/** The refusal for a person who may not use the browser, or null. */
const browserRefusal = (user) =>
  tenantAccess.can(user, 'browser.use') ? null : { status: 403, code: 'BROWSER_NOT_GRANTED' };

/** A profile's state in the live service's words: a person holds its screen, it runs, or it is off. */
function profileState(profile) {
  if (profile?.handoff) {
    return 'handoff';
  }
  return profile?.running ? 'running' : 'off';
}

/**
 * The person's own profiles as the head's browser panel reads them: the live service's first `state` event, asked as the person, which
 * holds only what they may reach. A profile is named by the host's own name (`handoffProfile`), the one the broker takes.
 * @returns {Promise<{ profiles: Array<{ name: string, state: string }> } | { status: number, code: string }>}
 */
async function personsProfiles(config, user) {
  const identity = identityHeaders(user, { aud: LIVE_AUDIENCE });
  if (Object.keys(identity).length === 0) {
    logger.error('[machines] the browser identity cannot be signed (the identity key)');
    return { status: 503, code: 'BROWSER_UNAVAILABLE' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BROWSER_TIMEOUT_MS);
  try {
    const response = await fetch(new URL('/live/stream?pictures=0', config.live), {
      headers: {
        'x-browser-gate-key': config.key,
        ...identity,
        accept: 'text/event-stream',
      },
      signal: controller.signal,
    });
    if (!response.ok || response.body == null) {
      logger.error(`[machines] the live browser service answered ${response.status}`);
      return { status: 502, code: 'BROWSER_UNAVAILABLE' };
    }
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of response.body) {
      text += decoder.decode(chunk, { stream: true });
      const found = /(?:^|\n)event: state\ndata: (.*)\n\n/.exec(text);
      if (found) {
        const state = JSON.parse(found[1]);
        const profiles = (Array.isArray(state?.profiles) ? state.profiles : [])
          .map((p) => ({
            name: String(p?.handoffProfile ?? p?.name ?? ''),
            state: profileState(p),
          }))
          .filter((p) => new RegExp(`^${BROWSER_PROFILE}$`).test(p.name));
        return { profiles };
      }
      if (text.length > BROWSER_MAX_BYTES) {
        break;
      }
    }
    return { status: 502, code: 'BROWSER_UNAVAILABLE' };
  } catch (error) {
    logger.error(`[machines] could not read the person's profiles: ${error.message}`);
    return { status: 502, code: 'BROWSER_UNAVAILABLE' };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Each made profile's one line of purpose, by name, from the broker; empty when the broker does not say. */
async function purposesOf(config) {
  try {
    const response = await fetch(new URL('/made', config.broker), {
      headers: { 'x-browser-gate-key': config.key },
      signal: AbortSignal.timeout(BROWSER_TIMEOUT_MS),
    });
    const body = response.ok ? await response.json() : null;
    return new Map(
      (Array.isArray(body?.profiles) ? body.profiles : []).map((p) => [
        String(p?.name),
        typeof p?.purpose === 'string' ? p.purpose : '',
      ]),
    );
  } catch {
    return new Map();
  }
}

/** What the broker is sent for a person's machine: the service key, the person's signed identity, and which machine asks (never its key). */
function brokerHeaders(config, user, machine) {
  const identity = identityHeaders(user, { aud: BROKER_AUDIENCE });
  if (Object.keys(identity).length === 0) {
    return null;
  }
  return {
    'x-browser-gate-key': config.key,
    ...identity,
    'x-vera-machine': machine.id,
  };
}

/** The profile's address in the answers: ours, in the same scheme the machine reached us on. */
function publicBases(req, profile) {
  const http = `${baseOf(req)}/browser/${profile}`;
  return { http, ws: http.replace(/^http/, 'ws') };
}

/** Rewrites the addresses of one JSON answer to this relay's; a tab's own `url` is the page's and stays. */
function rewriteAddresses(value, bases) {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteAddresses(item, bases));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const out = {};
  for (const [name, inner] of Object.entries(value)) {
    if (name === 'webSocketDebuggerUrl' || name.startsWith('devtoolsFrontendUrl')) {
      const door =
        typeof inner === 'string'
          ? /\/devtools\/(browser|page)\/([A-Za-z0-9_-]+)(?=$|[?&])/.exec(
              name === 'webSocketDebuggerUrl' ? inner : decodeURIComponent(inner),
            )
          : null;
      if (door) {
        const wsAddress = `${bases.ws}/devtools/${door[1]}/${door[2]}`;
        out[name] =
          name === 'webSocketDebuggerUrl'
            ? wsAddress
            : `${bases.http}/devtools/inspector.html?${bases.ws.startsWith('wss') ? 'wss' : 'ws'}=${wsAddress.replace(/^wss?:\/\//, '')}`;
      }
    } else {
      out[name] = rewriteAddresses(inner, bases);
    }
  }
  return out;
}

/** One buffered request to the broker: `{ status, headers, body }`. */
function brokerCall(config, { method, path, headers }) {
  return new Promise((resolve, reject) => {
    const upstream = http.request(
      {
        hostname: config.broker.hostname,
        port: config.broker.port || undefined,
        method,
        path,
        headers: { ...headers, 'accept-encoding': 'identity' },
        timeout: BROWSER_TIMEOUT_MS,
      },
      (answer) => {
        const parts = [];
        let size = 0;
        answer.on('data', (chunk) => {
          size += chunk.length;
          if (size > BROWSER_MAX_BYTES) {
            upstream.destroy(new Error('answer too large'));
            return;
          }
          parts.push(chunk);
        });
        answer.on('end', () =>
          resolve({
            status: answer.statusCode ?? 502,
            headers: answer.headers,
            body: Buffer.concat(parts),
          }),
        );
        answer.on('error', reject);
      },
    );
    upstream.on('timeout', () => upstream.destroy(new Error('timed out')));
    upstream.on('error', reject);
    upstream.end();
  });
}

/** The person's profiles with the purpose each carries, for `GET /browser`. */
async function listBrowser(config, user, res) {
  const own = await personsProfiles(config, user);
  if (!own.profiles) {
    return send(res, own.status, { code: own.code });
  }
  const purposes = await purposesOf(config);
  return send(res, 200, {
    profiles: own.profiles.map((p) => ({
      name: p.name,
      purpose: purposes.get(p.name) ?? '',
      state: p.state,
    })),
  });
}

/** The Chrome DevTools HTTP endpoints of one of the person's profiles, through the broker. */
async function proxyBrowser(req, res, { config, user, machine, target }) {
  const own = await personsProfiles(config, user);
  if (!own.profiles) {
    return send(res, own.status, { code: own.code });
  }
  /** A profile that is not the person's is one that does not exist: the same answer for both. */
  if (!own.profiles.some((p) => p.name === target.profile)) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  const headers = brokerHeaders(config, user, machine);
  if (headers === null) {
    logger.error('[machines] the broker identity cannot be signed (the identity key)');
    return send(res, 503, { code: 'BROWSER_UNAVAILABLE' });
  }
  let answer;
  try {
    answer = await brokerCall(config, {
      method: req.method,
      path: `/raw/${target.profile}/${target.rest}${target.query}`,
      headers,
    });
  } catch (error) {
    logger.error(`[machines] the broker did not answer: ${error.message}`);
    return send(res, 502, { code: 'BROWSER_UNAVAILABLE' });
  }
  const type = String(answer.headers['content-type'] ?? '');
  if (/json/i.test(type)) {
    try {
      const rewritten = rewriteAddresses(
        JSON.parse(answer.body.toString('utf8')),
        publicBases(req, target.profile),
      );
      return res.status(answer.status).type('application/json').send(JSON.stringify(rewritten));
    } catch {
      // Chrome labels its plain-text answers ("Target is closing", "Target activated") as JSON; they go through as they came, as the broker and the front pass them.
    }
  }
  if (type !== '') {
    res.type(type);
  }
  return res.status(answer.status).send(answer.body);
}

// ----- a handoff of a profile's screen, asked by the machine's coding agent ----------------------------------------------

const HANDOFF_ROUTE = new RegExp(`^/browser/(${BROWSER_PROFILE})/handoff$`);
const HANDOFF_METHODS = new Set(['GET', 'POST', 'DELETE']);
/** The name the escalation service's `/handoff/<profile>` takes (`handoff-mcp.mjs`): narrower than the names the broker takes. */
const HANDOFF_PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HANDOFF_PAGE = /^https?:\/\/\S{1,2000}$/;
/** What the person's phone shows: the escalation service holds the same limit. */
const HANDOFF_MAX_REASON = 90;
const HANDOFF_MAX_STEPS = 10;
const HANDOFF_MAX_STEP = 200;
const HANDOFF_MIN_MINUTES = 1;
const HANDOFF_MAX_MINUTES = 60;

/** `{ args }` for a request's body, or `{ reason }`, the refusal in words. */
function handoffArguments(body) {
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (reason === '' || reason.length > HANDOFF_MAX_REASON) {
    return {
      reason: `reason is one line of up to ${HANDOFF_MAX_REASON} characters: what site and what is needed`,
    };
  }
  const args = { reason };
  if (body.steps !== undefined) {
    const { steps } = body;
    const lines =
      Array.isArray(steps) &&
      steps.length <= HANDOFF_MAX_STEPS &&
      steps.every(
        (step) => typeof step === 'string' && step.trim() !== '' && step.length <= HANDOFF_MAX_STEP,
      );
    if (!lines) {
      return {
        reason: `steps is a list of up to ${HANDOFF_MAX_STEPS} lines of up to ${HANDOFF_MAX_STEP} characters each`,
      };
    }
    args.steps = steps;
  }
  if (body.page !== undefined) {
    if (typeof body.page !== 'string' || !HANDOFF_PAGE.test(body.page)) {
      return { reason: 'page must be an http(s) URL' };
    }
    args.page = body.page;
  }
  if (body.timeoutMin !== undefined) {
    const minutes = body.timeoutMin;
    if (
      typeof minutes !== 'number' ||
      !(minutes >= HANDOFF_MIN_MINUTES && minutes <= HANDOFF_MAX_MINUTES)
    ) {
      return {
        reason: `timeoutMin is a number of minutes from ${HANDOFF_MIN_MINUTES} to ${HANDOFF_MAX_MINUTES}`,
      };
    }
    args.timeoutMin = minutes;
  }
  return { args };
}

/** What the escalation service says to `name` for the machine's person, or the refusal to send: `{ answer }` or `{ status, body }`. */
async function askEscalation(user, machine, profile, name, args) {
  try {
    return {
      answer: await tenantEscalation.machineHandoff(user, {
        profile,
        machine: machine.id,
        name,
        args,
      }),
    };
  } catch (error) {
    if (error.unidentified) {
      logger.error('[machines] the escalation identity cannot be signed (the identity key)');
      return { status: 503, body: { code: 'HANDOFF_UNAVAILABLE' } };
    }
    if (error.toolError) {
      return { status: 400, body: { code: 'INVALID_HANDOFF', reason: error.message } };
    }
    logger.error(`[machines] the escalation service did not answer a handoff: ${error.message}`);
    return { status: 502, body: { code: 'HANDOFF_UNAVAILABLE' } };
  }
}

/** Whether the person's own handoff on the profile is still open, and who holds it: the escalation service's view, which knows the record itself. */
async function handoffStatus(user, profile, res) {
  try {
    const { status, body } = await tenantEscalation.screenStatus(user, { profile });
    if (status !== 200 || body?.ok !== true) {
      logger.error(`[machines] the escalation service answered ${status} to a handoff status`);
      return send(res, 502, { code: 'HANDOFF_UNAVAILABLE' });
    }
    return send(res, 200, {
      open: body.open === true,
      heldBy: typeof body.heldBy === 'string' ? body.heldBy : null,
      deadline: typeof body.deadline === 'string' ? body.deadline : null,
      /** The head's own clock, so a machine tells an expiry from an answer without trusting its own. */
      now: new Date().toISOString(),
    });
  } catch (error) {
    logger.error(`[machines] could not read a handoff's status: ${error.message}`);
    return send(res, 502, { code: 'HANDOFF_UNAVAILABLE' });
  }
}

router.all(HANDOFF_ROUTE, jsonBody, bodyError, async (req, res) => {
  if (!HANDOFF_METHODS.has(req.method)) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  const found = await authenticate(req, res, BROWSER_DOOR);
  if (!found) {
    return undefined;
  }
  const { machine, user } = found;
  const refusal = browserRefusal(user);
  if (refusal) {
    return send(res, refusal.status, { code: refusal.code });
  }
  const config = browserConfig();
  if (config === null) {
    return send(res, 404, { code: 'BROWSER_NOT_CONFIGURED' });
  }
  const profile = req.params[0];
  const own = await personsProfiles(config, user);
  if (!own.profiles) {
    return send(res, own.status, { code: own.code });
  }
  /** A profile that is not the person's is one that does not exist: the same answer for both. */
  if (!own.profiles.some((p) => p.name === profile)) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  if (!HANDOFF_PROFILE.test(profile)) {
    return send(res, 400, {
      code: 'INVALID_HANDOFF',
      reason: 'this profile has a name that cannot be handed over',
    });
  }
  if (req.method === 'GET') {
    return handoffStatus(user, profile, res);
  }
  let args = {};
  if (req.method === 'POST') {
    const checked = handoffArguments(req.body);
    if (!checked.args) {
      return send(res, 400, { code: 'INVALID_HANDOFF', reason: checked.reason });
    }
    args = checked.args;
  }
  const asked = await askEscalation(
    user,
    machine,
    profile,
    req.method === 'POST' ? 'request_handoff' : 'end_handoff',
    args,
  );
  return asked.answer ? send(res, 200, asked.answer) : send(res, asked.status, asked.body);
});

// ----- a question the machine's coding agent asks its person ---------------------------------------------------------------

const ASK_ID = /^gate-[0-9a-f-]{36}$/;
const ASK_DOOR = { door: 'ask' };
const ASK_FIELDS = ['question', 'options', 'context', 'expiresMin'];
/** A question and its context are some thousands of characters: more than `JSON_LIMIT` once escaped. */
const askBody = express.json({ limit: '64kb' });

/** The escalation service's answer about a question, as the machine is told it: its refusals as they are, anything else a 502. */
async function relayAsk(res, call) {
  let answer;
  try {
    answer = await call();
  } catch (error) {
    if (!error.unidentified) {
      logger.error(`[machines] the escalation service did not answer a question: ${error.message}`);
    }
    return send(res, error.unidentified ? 503 : 502, { code: 'ASK_UNAVAILABLE' });
  }
  const { status, body } = answer;
  if (status === 200 && body?.ok === true) {
    const { ok: _ok, ...rest } = body;
    return send(res, 200, rest);
  }
  if ((status === 400 || status === 404 || status === 429) && body !== null) {
    return send(res, status, { code: String(body.code).toUpperCase(), reason: body.reason });
  }
  logger.warn(`[machines] the escalation service answered ${status} to a question`);
  return send(res, 502, { code: 'ASK_UNAVAILABLE' });
}

router.post(
  '/ask',
  async (req, res, next) => {
    /** The key is checked before a body is read, so a refused machine's body is never parsed. */
    const found = await authenticate(req, res, ASK_DOOR);
    if (!found) {
      return undefined;
    }
    req.found = found;
    return next();
  },
  askBody,
  bodyError,
  async (req, res) => {
    const body = req.body ?? {};
    const { user, machine } = req.found;
    const question = Object.fromEntries(
      ASK_FIELDS.filter((field) => body[field] !== undefined).map((field) => [field, body[field]]),
    );
    return relayAsk(res, () =>
      tenantEscalation.machineAsk(user, { ...question, machine: machine.id, name: machine.name }),
    );
  },
);
router.get('/ask/:id', async (req, res) => {
  /** The path comes first: an id that cannot be one is a 404 whoever asks. */
  if (!ASK_ID.test(req.params.id)) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  const found = await authenticate(req, res, ASK_DOOR);
  if (!found) {
    return undefined;
  }
  return relayAsk(res, () =>
    tenantEscalation.machineAskStatus(found.user, {
      machine: found.machine.id,
      id: req.params.id,
    }),
  );
});

router.post(
  '/notify',
  async (req, res, next) => {
    const found = await authenticate(req, res, ASK_DOOR);
    if (!found) {
      return undefined;
    }
    req.found = found;
    return next();
  },
  askBody,
  bodyError,
  async (req, res) => {
    const { user, machine } = req.found;
    const { title, link } = req.body ?? {};
    return relayAsk(res, () =>
      tenantEscalation.machineNotify(user, {
        class: req.body?.class,
        title,
        link,
        machine: machine.id,
        name: machine.name,
      }),
    );
  },
);

// ----- the person's artifacts: published, listed and read from the machine ---------------------------------------------------

const ARTIFACTS_DOOR = { door: 'artifacts' };
const ARTIFACT_SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
/** A publish carries its files as base64: the service takes 32 MiB of them (`ARTIFACTS_MAX_BYTES`). */
const ARTIFACTS_MAX_BODY_BYTES = 46_000_000;
const PUBLISH_TIMEOUT_MS = 120_000;

/** Publishes one machine may make in an hour: each new one is a push to the person. */
const PUBLISHES_PER_HOUR = 20;
const publishedAt = new Map();
/** Whether `machine` may publish once more, counting this time. In memory: a restart forgets it. */
function mayPublish(machine) {
  const key = String(machine._id);
  const now = Date.now();
  const recent = (publishedAt.get(key) ?? []).filter((at) => at > now - 60 * 60 * 1000);
  if (recent.length >= PUBLISHES_PER_HOUR) {
    return false;
  }
  publishedAt.set(key, [...recent, now]);
  return true;
}
const artifactBody = express.json({ limit: ARTIFACTS_MAX_BODY_BYTES });

/**
 * A machine's publish, rebuilt before it is passed on: it is bound to no chat (an answer to its questions writes into none), it
 * replaces nothing, and who published it and whether it pushes are the head's to say, from the key and the machine's profile.
 */
async function publishArtifact(req, res, { machine, url, headers }) {
  const read = await new Promise((resolve) => {
    artifactBody(req, res, (error) => resolve({ error }));
  });
  if (read.error || req.body === null || typeof req.body !== 'object' || Array.isArray(req.body)) {
    const tooLarge = read.error?.type === 'entity.too.large';
    return send(res, tooLarge ? 413 : 400, { code: tooLarge ? 'BODY_TOO_LARGE' : 'INVALID_BODY' });
  }
  if (!mayPublish(machine)) {
    return send(res, 429, {
      code: 'TOO_MANY',
      reason: `this machine has published ${PUBLISHES_PER_HOUR} artifacts in the last hour`,
    });
  }
  const { conversationId: _c, replace: _r, by: _b, machine: _m, ...page } = req.body;
  try {
    const answer = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        ...page,
        by: `machine:${machine.id}`,
        machine: { name: machine.name, push: machine.doors?.ask !== false },
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    });
    return send(res, answer.status, await answer.json());
  } catch (error) {
    logger.error(`[machines] the artifacts service did not answer a publish: ${error.message}`);
    return send(res, 502, { code: 'ARTIFACTS_UNAVAILABLE' });
  }
}

async function relayArtifacts(req, res) {
  const { slug } = req.params;
  if (slug !== undefined && !ARTIFACT_SLUG.test(slug)) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  const found = await authenticate(req, res, ARTIFACTS_DOOR);
  if (!found) {
    return undefined;
  }
  const { machine, user } = found;
  const service = originFrom('TENANT_ARTIFACTS_URL');
  const key = (process.env.ARTIFACTS_API_KEY ?? '').trim();
  if (service === null || key === '') {
    return send(res, 404, { code: 'ARTIFACTS_NOT_CONFIGURED' });
  }
  const identity = identityHeaders(user, { aud: 'artifacts' });
  if (Object.keys(identity).length === 0) {
    logger.error('[machines] the artifacts identity cannot be signed (the identity key)');
    return send(res, 503, { code: 'ARTIFACTS_UNAVAILABLE' });
  }
  const headers = { authorization: `Bearer ${key}`, ...identity };
  if (req.method === 'POST') {
    return publishArtifact(req, res, { machine, url: new URL('/artifacts', service), headers });
  }
  const html = slug !== undefined && req.query.html === '1' ? '?html=1' : '';
  return pipeToUpstream({
    req,
    res,
    origin: service,
    path: `/artifacts${slug === undefined ? '' : `/${slug}`}${html}`,
    headers: { ...callerHeaders(req.headers), ...headers },
    tag: 'machines-remote',
    unavailableCode: 'ARTIFACTS_UNAVAILABLE',
    watch: {
      everyMs: options.recheckMs,
      alive: () => machines.machineExists(machine, ARTIFACTS_DOOR),
    },
  });
}

/** TENANT-ONLY: `vera project import`, a folder of the machine into one of the person's projects. */
router.use('/projects', createMachineProjects(authenticate));

/** Reading and publishing only: closing, sharing and every other route of the service are a 404 like any path that is not relayed. */
router.get(['/artifacts', '/artifacts/:slug'], relayArtifacts);
router.post('/artifacts', relayArtifacts);

router.use('/browser', async (req, res) => {
  const isList = req.path === '/' || req.path === '';
  const target = isList ? null : browserTarget(req.url);
  if (
    (!isList && (target === null || target.socket)) ||
    !BROWSER_METHODS.has(req.method) ||
    (isList && req.method !== 'GET')
  ) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  const found = await authenticate(req, res, BROWSER_DOOR);
  if (!found) {
    return undefined;
  }
  const { machine, user } = found;
  const refusal = browserRefusal(user);
  if (refusal) {
    return send(res, refusal.status, { code: refusal.code });
  }
  const config = browserConfig();
  if (config === null) {
    return send(res, 404, { code: 'BROWSER_NOT_CONFIGURED' });
  }
  return isList
    ? listBrowser(config, user, res)
    : proxyBrowser(req, res, { config, user, machine, target });
});

/** Answers an upgrade with a plain HTTP refusal and drops the socket. */
function refuseUpgrade(socket, status, text) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Joins two sockets, both ways and byte for byte, and ends both when either does or when `alive` says the caller has lost its right. */
function joinSockets(client, upstream, alive) {
  const close = () => {
    clearInterval(timer);
    client.destroy();
    upstream.destroy();
  };
  const timer = setInterval(async () => {
    if (!(await Promise.resolve(alive()).catch(() => true))) {
      close();
    }
  }, options.recheckMs);
  timer.unref();
  client.on('close', close);
  client.on('error', close);
  upstream.on('close', close);
  upstream.on('error', close);
  client.pipe(upstream);
  upstream.pipe(client);
}

async function browserUpgrade(req, socket, head) {
  const target = browserTarget(req.url.slice(BROWSER_PREFIX.length));
  if (target === null || !target.socket || req.method !== 'GET') {
    return refuseUpgrade(socket, 404, 'Not Found');
  }
  const looked = await lookupKey(req.headers.authorization, BROWSER_DOOR);
  if (!looked.found) {
    return refuseUpgrade(socket, looked.status, 'Unauthorized');
  }
  const { machine, user } = looked.found;
  if (browserRefusal(user)) {
    return refuseUpgrade(socket, 403, 'Forbidden');
  }
  const config = browserConfig();
  if (config === null) {
    return refuseUpgrade(socket, 404, 'Not Found');
  }
  const own = await personsProfiles(config, user);
  if (!own.profiles) {
    return refuseUpgrade(socket, own.status, 'Bad Gateway');
  }
  if (!own.profiles.some((p) => p.name === target.profile)) {
    return refuseUpgrade(socket, 404, 'Not Found');
  }
  const headers = brokerHeaders(config, user, machine);
  if (headers === null || socket.destroyed) {
    return refuseUpgrade(socket, 503, 'Service Unavailable');
  }
  const forwarded = {};
  for (const name of [
    'sec-websocket-key',
    'sec-websocket-version',
    'sec-websocket-protocol',
    'sec-websocket-extensions',
  ]) {
    if (req.headers[name] !== undefined) {
      forwarded[name] = req.headers[name];
    }
  }
  const upstream = http.request({
    hostname: config.broker.hostname,
    port: config.broker.port || undefined,
    method: 'GET',
    path: `/raw/${target.profile}/${target.rest}${target.query}`,
    headers: { ...headers, ...forwarded, connection: 'Upgrade', upgrade: 'websocket' },
  });
  upstream.on('upgrade', (answer, upstreamSocket, upstreamHead) => {
    const lines = [];
    for (let i = 0; i < answer.rawHeaders.length; i += 2) {
      lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
    }
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
    if (upstreamHead.length > 0) {
      socket.write(upstreamHead);
    }
    if (head.length > 0) {
      upstreamSocket.write(head);
    }
    joinSockets(socket, upstreamSocket, async () => {
      const standing = await machines.machineExists(machine, BROWSER_DOOR);
      return standing && browserRefusal(user) === null;
    });
  });
  /** The broker said no (a profile that is not theirs, no key, a profile that will not start): the caller is told the same, without the body. */
  upstream.on('response', (answer) => {
    answer.resume();
    refuseUpgrade(socket, answer.statusCode === 404 ? 404 : 502, 'Refused');
  });
  upstream.on('error', (error) => {
    logger.error(`[machines] the broker did not answer an upgrade: ${error.message}`);
    if (!socket.destroyed) {
      refuseUpgrade(socket, 502, 'Bad Gateway');
    }
  });
  upstream.end();
  return undefined;
}

/**
 * Serves the profile WebSocket doors on `server` (`/api/machines/remote/browser/<profile>/devtools/...`). It leaves every other upgrade
 * to whoever else listens. After the upgrade the two sockets are joined byte for byte: no frame is read, so none is capped.
 * @param {import('node:http').Server} server
 */
function attachBrowserUpgrade(server) {
  server.on('upgrade', (req, socket, head) => {
    if (!(req.url ?? '').startsWith(`${BROWSER_PREFIX}/`)) {
      return;
    }
    socket.on('error', () => {});
    /* No express middleware runs before an upgrade: the installation's tenant, as every door of a machine's key is in. */
    runInTenant(undefined, async () => browserUpgrade(req, socket, head)).catch((error) => {
      logger.error(`[machines] a browser upgrade failed: ${error.message}`);
      if (!socket.destroyed) {
        refuseUpgrade(socket, 502, 'Bad Gateway');
      }
    });
  });
}

// ----- the person's connectors: Vera is the one source (tenant-only) ------------------------------------------------------------

const CONNECTOR_PATH = /^\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\/mcp\/?$/;
const CONNECTOR_BODY_LIMIT = '4mb';
const connectorBody = express.json({
  limit: CONNECTOR_BODY_LIMIT,
  type: ['application/json', 'application/*+json'],
});

/** Reads the body of a JSON-RPC post: `{ payload }`, or `{ status, message }` for a body that is too big or not JSON. */
function readConnectorBody(req, res) {
  return new Promise((resolve) => {
    connectorBody(req, res, (error) => {
      if (!error) {
        return resolve({ payload: req.body });
      }
      return resolve(
        error.type === 'entity.too.large'
          ? { status: 413, message: 'the body is too big' }
          : { status: 400, message: 'the body is not JSON' },
      );
    });
  });
}

/**
 * What this machine is told to do beyond the skills: which of the product's hooks are on for it, as `{ hooks: { <id>: boolean } }` (every id, an old machine's all on).
 * It is its own route and not part of the bundle, which can answer 304 or, for a machine given neither skills nor rules, 403. Any live key may ask: the switches are the machine's own.
 */
router.get('/settings', async (req, res) => {
  const found = await authenticate(req, res);
  if (!found) {
    return undefined;
  }
  try {
    const stored = await machines.getHookSettings(found.user);
    return send(res, 200, {
      receives: machines.receivesView(found.machine.receives),
      hooks: machines.hooksView(found.machine),
      hookSettings: stored ? { gmail: stored.gmail } : null,
    });
  } catch (error) {
    logger.error(`[machines] could not read the settings of a machine: ${error.message}`);
    return send(res, 500, { code: 'MACHINES_UNAVAILABLE' });
  }
});
router.all('/settings', (_req, res) => {
  res.set('Allow', 'GET');
  return send(res, 405, { code: 'METHOD_NOT_ALLOWED' });
});

router.post('/settings/adopt', async (req, res, next) => {
  const found = await authenticate(req, res);
  if (!found) {
    return undefined;
  }
  req.found = found;
  return next();
});
router.post('/settings/adopt', jsonBody, bodyError, async (req, res) => {
  const settings = machines.parseHookSettings(req.body?.hookSettings);
  if (settings === null) {
    return send(res, 400, { code: 'INVALID_HOOK_SETTINGS' });
  }
  try {
    return send(res, 200, {
      adopted: await machines.adoptHookSettings(req.found.user, settings),
    });
  } catch (error) {
    logger.error(`[machines] could not adopt the hook settings of a machine: ${error.message}`);
    return send(res, 500, { code: 'MACHINES_UNAVAILABLE' });
  }
});
router.all('/settings/adopt', (_req, res) => {
  res.set('Allow', 'POST');
  return send(res, 405, { code: 'METHOD_NOT_ALLOWED' });
});

/** A value may be a whole .env or a PEM, which JSON escapes past `JSON_LIMIT`: its own, larger limit (the Settings service stops at 16 KB of value). */
const secretBody = express.json({ limit: '64kb' });
const SECRET_NAME_ROUTE = /^[a-z][a-z0-9-]{0,62}$/;
const SECRET_FIELDS = ['value', 'note', 'type', 'path'];
const LEASE_ID_ROUTE = /^ls_[0-9a-f]{24}$/;

/** What the relay of the keys answers a machine: the Settings service's answer or refusal, never cached. */
const sendSecret = (res, answer) => {
  res.set('Cache-Control', 'no-store');
  return send(res, answer.status, answer.body);
};

/**
 * A read of a key that asks first (`call`, which the broker refused with `APPROVAL_REQUIRED`): the person is asked through the escalation
 * service, and only their yes records an approval, after which the read is made once more. Until then the machine is told to wait on the
 * question's id; a no is a 403.
 */
async function askingFirst(found, name, call) {
  const answer = await call();
  if (answer.status !== 409 || answer.body?.code !== 'APPROVAL_REQUIRED') {
    return answer;
  }
  const { user, machine } = found;
  const asked = await tenantEscalation
    .machineLease(user, { machine: machine.id, name: machine.name, secret: name })
    .catch(() => null);
  const state = asked?.status === 200 ? asked.body?.status : undefined;
  if (state === 'denied') {
    return { status: 403, body: { code: 'DENIED', message: 'the owner said no to this key' } };
  }
  if (state === 'pending') {
    return {
      status: 409,
      body: {
        code: 'APPROVAL_REQUIRED',
        message: 'the owner was asked to allow this key',
        ask: asked.body.id,
        deadline: asked.body.deadline,
      },
    };
  }
  if (state !== 'approved') {
    return answer;
  }
  const machineSecrets = require('~/server/services/machineSecrets');
  const recorded = await machineSecrets.approve(user, machine, name);
  return recorded.status === 200 ? call() : recorded;
}

/** Where the question about a key stands, for the machine that was told to wait on it. */
router.get('/secrets/asks/:id', async (req, res) => {
  if (!ASK_ID.test(req.params.id)) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  const found = await authenticate(req, res, SECRETS_DOOR);
  if (!found) {
    return undefined;
  }
  return relayAsk(res, () =>
    tenantEscalation.machineAskStatus(found.user, {
      machine: found.machine.id,
      id: req.params.id,
    }),
  );
});

router.get('/secrets', async (req, res) => {
  const found = await authenticate(req, res, SECRETS_DOOR);
  if (!found) {
    return undefined;
  }
  try {
    const machineSecrets = require('~/server/services/machineSecrets');
    return sendSecret(res, await machineSecrets.listFor(found.user, found.machine));
  } catch (error) {
    logger.error(`[machines] the keys failed: ${error?.name ?? 'Error'}`);
    return send(res, 502, { code: 'SECRETS_UNAVAILABLE' });
  }
});
router.all('/secrets', (_req, res) => {
  res.set('Allow', 'GET');
  return send(res, 405, { code: 'METHOD_NOT_ALLOWED' });
});

router.get('/secrets/:name', async (req, res) => {
  /** The path comes first: a name that cannot be one is a 404 whoever asks. */
  if (!SECRET_NAME_ROUTE.test(req.params.name)) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  const found = await authenticate(req, res, SECRETS_DOOR);
  if (!found) {
    return undefined;
  }
  try {
    const machineSecrets = require('~/server/services/machineSecrets');
    const { name } = req.params;
    return sendSecret(
      res,
      await askingFirst(found, name, () => machineSecrets.read(found.user, found.machine, name)),
    );
  } catch (error) {
    logger.error(`[machines] a key failed: ${error?.name ?? 'Error'}`);
    return send(res, 502, { code: 'SECRETS_UNAVAILABLE' });
  }
});
router.post(
  '/secrets/:name/lease',
  async (req, res, next) => {
    if (!SECRET_NAME_ROUTE.test(req.params.name)) {
      return send(res, 404, { code: 'NOT_FOUND' });
    }
    /** The key is checked before a body is read, so a refused machine's body is never parsed. */
    const found = await authenticate(req, res, SECRETS_DOOR);
    if (!found) {
      return undefined;
    }
    req.found = found;
    return next();
  },
  express.json({ limit: '1kb' }),
  bodyError,
  async (req, res) => {
    const body = req.body ?? {};
    if (
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => key !== 'ttlSec') ||
      (body.ttlSec !== undefined && !Number.isInteger(body.ttlSec))
    ) {
      return send(res, 400, { code: 'INVALID_BODY' });
    }
    try {
      const machineSecrets = require('~/server/services/machineSecrets');
      const { user, machine } = req.found;
      const { name } = req.params;
      return sendSecret(
        res,
        await askingFirst(req.found, name, () => machineSecrets.lease(user, machine, name, body)),
      );
    } catch (error) {
      logger.error(`[machines] a lease failed: ${error?.name ?? 'Error'}`);
      return send(res, 502, { code: 'SECRETS_UNAVAILABLE' });
    }
  },
);
/** Giving a lease back stays open with the keys switched off: it only ends one. */
router.delete('/secrets/leases/:id', async (req, res) => {
  if (!LEASE_ID_ROUTE.test(req.params.id)) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  const found = await authenticate(req, res);
  if (!found) {
    return undefined;
  }
  try {
    const machineSecrets = require('~/server/services/machineSecrets');
    return sendSecret(res, await machineSecrets.release(found.user, found.machine, req.params.id));
  } catch (error) {
    logger.error(`[machines] giving a lease back failed: ${error?.name ?? 'Error'}`);
    return send(res, 502, { code: 'SECRETS_UNAVAILABLE' });
  }
});
router.all('/secrets/leases/:id', (_req, res) => {
  res.set('Allow', 'DELETE');
  return send(res, 405, { code: 'METHOD_NOT_ALLOWED' });
});
router.all('/secrets/:name/lease', (_req, res) => {
  res.set('Allow', 'POST');
  return send(res, 405, { code: 'METHOD_NOT_ALLOWED' });
});

router.put(
  '/secrets/:name',
  async (req, res, next) => {
    if (!SECRET_NAME_ROUTE.test(req.params.name)) {
      return send(res, 404, { code: 'NOT_FOUND' });
    }
    /** The key is checked before a body is read, so a refused machine's body is never parsed. */
    const found = await authenticate(req, res, SECRETS_DOOR);
    if (!found) {
      return undefined;
    }
    req.found = found;
    return next();
  },
  secretBody,
  bodyError,
  async (req, res) => {
    const body = req.body;
    if (
      body === null ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => !SECRET_FIELDS.includes(key))
    ) {
      return send(res, 400, { code: 'INVALID_BODY' });
    }
    try {
      const machineSecrets = require('~/server/services/machineSecrets');
      return sendSecret(
        res,
        await machineSecrets.put(req.found.user, req.found.machine, req.params.name, body),
      );
    } catch (error) {
      logger.error(`[machines] setting a key failed: ${error?.name ?? 'Error'}`);
      return send(res, 502, { code: 'SECRETS_UNAVAILABLE' });
    }
  },
);
router.all('/secrets/:name', (req, res) => {
  if (!SECRET_NAME_ROUTE.test(req.params.name)) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  res.set('Allow', 'GET, PUT');
  return send(res, 405, { code: 'METHOD_NOT_ALLOWED' });
});

router.use('/connectors', async (req, res) => {
  const isList = req.path === '/' || req.path === '';
  const found = isList ? null : CONNECTOR_PATH.exec(req.path);
  /** The path comes first: one that is not served is a 404 whoever asks. */
  if (!isList && !found) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  if (req.method !== (isList ? 'GET' : 'POST')) {
    res.set('Allow', isList ? 'GET' : 'POST');
    return send(res, 405, { code: 'METHOD_NOT_ALLOWED' });
  }
  const authenticated = await authenticate(req, res);
  if (!authenticated) {
    return undefined;
  }
  const { machine, user } = authenticated;
  if (machine.receives?.connectors !== true) {
    return send(res, 403, { code: 'NOT_RECEIVED', needs: 'connectors' });
  }
  /** The person's section is checked on every call, so taking it away stops the keys that already work. */
  const hidden = machines.hiddenSection(user, 'connectors');
  if (hidden) {
    return send(res, 403, { code: 'SECTION_NOT_GRANTED', section: hidden });
  }
  try {
    /** Loaded when first used: it pulls in the head's whole MCP layer, which the pairing and the other relays do not need. */
    const connectorMachines = require('~/server/services/machineConnectors');
    if (isList) {
      const listed = await connectorMachines.listFor(user, machine);
      return listed.connectors
        ? send(res, 200, { connectors: listed.connectors })
        : send(res, listed.status, { code: listed.code });
    }
    const read = await readConnectorBody(req, res);
    if (read.status) {
      const code =
        read.status === 413 ? connectorMachines.RPC.invalidRequest : connectorMachines.RPC.parse;
      return send(res, read.status, connectorMachines.failure(null, code, read.message));
    }
    const answer = await connectorMachines.handleMcp({
      user,
      machine,
      name: found[1],
      payload: read.payload,
    });
    return answer.body === null
      ? res.status(answer.status).end()
      : send(res, answer.status, answer.body);
  } catch (error) {
    logger.error(`[machines] the connectors failed: ${error?.name ?? 'Error'}`);
    return send(res, 502, { code: 'CONNECTORS_UNAVAILABLE' });
  }
});

/** What the runner of a machine asks of Vera Code (`codeRunner.js`). */
router.post(
  '/code/:op',
  async (req, res, next) => {
    /** The key and the switch are checked before a body is read. */
    const found = await authenticate(req, res, CODE_DOOR);
    if (!found) {
      return undefined;
    }
    const hidden = machines.hiddenSection(found.user, 'connectors');
    if (hidden) {
      return send(res, 403, { code: 'SECTION_NOT_GRANTED', section: hidden });
    }
    res.locals.found = found;
    return next();
  },
  express.json({ limit: '256kb' }),
  (req, res) => require('./codeRunner').relayRunner(req, res, res.locals.found),
);

/** A Vera Code run's model calls, on its run token and no machine key. Loaded at the first call: it reaches the model clients, which this router does not. */
router.use('/models', (req, res, next) => require('./codeModels')(req, res, next));

/** The key a Vera Code run leases to push, under its run token (`codeLease.js`). */
router.use('/run', (req, res, next) => require('./codeLease')(req, res, next));

router.use(async (req, res) => {
  /** The path comes first: a path that is not relayed is a 404 whoever asks and whatever they hold. */
  const target = relayTarget(req.url);
  if (target === null || !RELAYED_METHODS.has(req.method)) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  const found = await authenticate(req, res);
  if (!found) {
    return undefined;
  }
  const { machine, user } = found;
  if (target.notesOf !== undefined && target.notesOf !== machine.id) {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  if (![target.needs].flat().some((need) => machine.receives?.[need])) {
    return send(res, 403, { code: 'NOT_RECEIVED', needs: target.needs });
  }
  /** The person's sections are checked on every call, so taking one away stops the keys that already work. */
  const hidden = machines.hiddenSection(user, target.needs);
  if (hidden) {
    return send(res, 403, { code: 'SECTION_NOT_GRANTED', section: hidden });
  }
  /** A stream that stays open asks again, so it ends when the machine is removed or the person loses the section. */
  const watch = {
    everyMs: options.recheckMs,
    alive: async () =>
      (await machines.machineExists(machine, { receives: [target.needs].flat() })) &&
      !machines.hiddenSection(user, target.needs),
  };
  if (target.to === 'memory') {
    return relayMemory(req, res, { machine, user, target, watch });
  }
  return relaySkills(req, res, { machine, user, target, watch });
});

function relayMemory(req, res, { machine, user, target, watch }) {
  const gate = originFrom('TENANT_MEMORY_GATE_URL');
  const key = (process.env.MEMORY_GATE_KEY ?? '').trim();
  if (gate === null || key === '') {
    return send(res, 404, { code: 'MEMORY_NOT_CONFIGURED' });
  }
  let bank;
  try {
    bank = machines.bankOf(user);
  } catch (error) {
    logger.error(`[machines] no memory bank for a machine's person: ${error.message}`);
    return send(res, 404, { code: 'MEMORY_NOT_CONFIGURED' });
  }
  return pipeToUpstream({
    req,
    res,
    origin: gate,
    path: target.path(bank),
    headers: {
      ...callerHeaders(req.headers),
      authorization: `Bearer ${key}`,
      'x-memory-tags': `machine:${machine.id}`,
    },
    tag: 'machines-remote',
    unavailableCode: 'MEMORY_UNAVAILABLE',
    maxBytes: MEMORY_MAX_BODY_BYTES,
    watch,
  });
}

/** What the machine was given, as the skills service reads it (`memory,skills,rules`, only the ones it has). */
const receivesOf = (machine) =>
  ['memory', 'skills', 'rules'].filter((name) => machine.receives?.[name] === true).join(',');

/** What the library's history lists of the always-on text: its commits say `rules(...)`, and so does the op of each. */
const RULES_OPS = new Set(['rules', 'notes', 'propose', 'approve', 'refuse']);
const isRulesEntry = (entry) =>
  RULES_OPS.has(entry?.op) || String(entry?.subject ?? '').startsWith('rules(');

/**
 * The library's history for a machine that does not receive the rules: the service's answer without the commits that changed the
 * rules or a machine's notes, whose subjects and reasons are the text it was not given.
 */
async function relayHistory(req, res, { service, path, headers }) {
  if (req.method !== 'GET') {
    return send(res, 404, { code: 'NOT_FOUND' });
  }
  try {
    /** A read has no body to describe. */
    const readHeaders = Object.fromEntries(
      Object.entries(headers).filter(([name]) => !name.startsWith('content-')),
    );
    const answer = await fetch(`${service.origin}${path}`, {
      headers: readHeaders,
      redirect: 'error',
      signal: AbortSignal.timeout(HISTORY_TIMEOUT_MS),
    });
    const body = await answer.json();
    if (answer.ok && Array.isArray(body?.entries)) {
      body.entries = body.entries.filter((entry) => !isRulesEntry(entry));
    }
    return send(res, answer.status, body);
  } catch (error) {
    logger.error(`[machines] the skills service did not answer the history: ${error.message}`);
    return send(res, 502, { code: 'SKILLS_UNAVAILABLE' });
  }
}

function relaySkills(req, res, { machine, user, target, watch }) {
  const service = originFrom('TENANT_SKILLS_URL');
  const key = (process.env.SKILLS_API_KEY ?? '').trim();
  if (service === null || key === '') {
    return send(res, 404, { code: 'SKILLS_NOT_CONFIGURED' });
  }
  const identity = identityHeaders(user, { aud: AUDIENCE });
  if (Object.keys(identity).length === 0) {
    logger.error('[machines] the skills identity cannot be signed (the identity key)');
    return send(res, 503, { code: 'SKILLS_UNAVAILABLE' });
  }
  const agent = String(req.headers['x-vera-agent'] ?? '');
  const headers = {
    ...callerHeaders(req.headers, { conditional: target.conditional === true }),
    authorization: `Bearer ${key}`,
    ...identity,
    'x-vera-machine': machine.id,
    'x-vera-agent': AGENT_HEADER.test(agent) ? agent : 'unknown',
    ...(target.machineView ? { 'x-vera-receives': receivesOf(machine) } : {}),
  };
  if (target.history && !machine.receives.rules) {
    return relayHistory(req, res, { service, path: target.path, headers });
  }
  return pipeToUpstream({
    req,
    res,
    origin: service,
    path: target.path,
    headers,
    tag: 'machines-remote',
    unavailableCode: 'SKILLS_UNAVAILABLE',
    maxBytes: SKILLS_MAX_BODY_BYTES,
    watch,
  });
}

module.exports = router;
module.exports.options = options;
module.exports.attachBrowserUpgrade = attachBrowserUpgrade;
