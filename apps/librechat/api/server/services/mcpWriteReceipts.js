const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { logger } = require('@librechat/data-schemas');
const { MESSAGE_UNKNOWN_MARK } = require('librechat-data-provider');
const {
  askCallRules,
  isAskCall,
  isChatRead,
  isReadCall,
  readCallRules,
} = require('@librechat/api');

/**
 * A gated MCP write (a send, a post, an invite) that is repeated after its first run must not
 * run twice. The approval card sits in front of every call, so it cannot tell a retry from a
 * new request: a turn whose tool response was lost, a model that re-issues a call it never saw
 * answered, a resume delivered twice, all end with a second card for a send that already left.
 * The servers behind these tools are third-party and keep no record, so the record is kept here,
 * at the one place every MCP tool call passes after its approval: `createToolInstance._call`.
 *
 * A call is receipted only when `endpoints.agents.toolApproval` would have asked about it (the
 * same list the card is rendered from), so reads and ungated writes are untouched.
 *
 * One file per call identity, written atomically, holding a state and a bounded outcome:
 *   pending   the call started and nothing was recorded after it
 *   done      the server answered with a result
 *   failed    the server answered that it did not do it (a tool error result, a JSON-RPC error
 *             that is not a timeout or a closed connection, a login refusal)
 *   unknown   it may or may not have run: a timeout, a dropped connection, an abort, any error
 *             that does not prove the request never ran, or a `pending` whose process died
 *
 * What a later identical call finds (identity = user, conversation, server, tool and canonical
 * arguments; the arguments are only hashed, never stored):
 *   done      the recorded outcome, marked as a replay; the server is not called. For `WINDOW_MS`
 *             (`KEEP_MS` when the tool call id is the same one: the SDK re-running a resumed
 *             node), and only while it was not superseded: a different write that settled in
 *             between (set X, set Y, set X runs the third call). A call id the scope already
 *             settled, or the record's own call id, is a re-run, never a deliberate revert
 *   failed    runs again: the server said nothing was done, so a retry is the only way it can
 *   pending   from a live process (this one, or another worker of the same container): refused
 *             as already running; from a dead one: it is unknown. A process is the one that
 *             wrote the record when its pid is alive and its start time (`procStart`) is the
 *             recorded one: a pid reused by a later process of a restarted container is not
 *   unknown   refused once with that said, and the record is dropped, so the person's next
 *             approval of the same call runs it. Applies for `KEEP_MS` whatever the call id.
 *             Never re-run silently, never blocked for good
 *   corrupt record
 *             refused once, quarantined: it is unknown whether the call already went through
 *
 * Claiming has no lock. A record file is named `<identity>.<generation>.json`, and a call claims
 * by creating the next generation exclusively (a fully written temp file linked into place, so
 * it is never seen half written; EEXIST means another call claimed it first, and the loser reads
 * the winner's record and decides again). Taking over a record that no longer applies (expired,
 * failed, superseded) is the same claim of the next generation: nothing is renamed or removed
 * before the claim, so two workers sharing the directory cannot both run a call, and a first
 * send is never refused because of the state of anything but a record of that same call.
 *
 * A per scope file (user, conversation, server) names the latest write that settled `done` or
 * `unknown`, with the last `SCOPE_IDS` tool call ids that did; a `failed` write never moves it.
 *
 * A store the disk cannot serve (unreadable, unwritable, full, read-only) is not an error to the
 * person: records fall back to a bounded in-memory map that holds the same states, consulted
 * the same way and winning a tie with the disk copy, lost when the process restarts, and the
 * failure is logged at error level. A call with no record at all is a first one and runs: a
 * missing record never skips a send.
 */

const WINDOW_MS = 5 * 60 * 1000;
const KEEP_MS = 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const MAX_OUTCOME_CHARS = 2000;
const MAX_MEMORY_RECORDS = 500;
const SCOPE_IDS = 8;
const MAX_CLAIM_ATTEMPTS = 8;
const CALL_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/**
 * What this module itself puts in the store; prune touches nothing else. An identity has a
 * directory of its own (`<identity>/<generation>.json`), so reading one never lists the others,
 * and the scope pointers live under `scopes/`.
 */
const IDENTITY_DIR = /^[0-9a-f]{64}$/;
const SCOPES_DIR = 'scopes';
const RECORD_FILE = /^\d{6}\.json(\.tmp-.+|\.bad-\d+)?$/;
const POINTER_FILE = /^[0-9a-f]{64}\.json(\.tmp-.+|\.bad-\d+)?$/;
/** The first layout (patch 31) kept every file in one directory: no longer read, only pruned. */
const LEGACY_FILE = /^[0-9a-f]{64}(\.\d{6})?\.json(\.tmp-.+|\.bad-\d+)?$/;
const GENERATION = /^(\d{6})\.json$/;
const generationName = (n) => `${String(n).padStart(6, '0')}.json`;
/** A record that vanishes between the list and the read is looked up again, this many times. */
const MAX_RELIST = 4;
const STATES = ['pending', 'done', 'failed', 'unknown', 'scope'];
/** Tells a record of this process from one a previous incarnation left under the same pid. */
const BOOT = crypto.randomUUID();

/**
 * A refusal the model must read as written. `_call` rethrows it before its error mapping, which
 * would otherwise turn a message that happens to contain `401`, `OAuth` or `authentication`
 * (a timestamp, a server name) into a login problem.
 */
class WriteReceiptRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'WriteReceiptRefusal';
  }
}

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const isAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

/**
 * When a process started, as the clock ticks since the host booted that `/proc/<pid>/stat` keeps
 * (field 22; `comm`, field 2, may hold spaces and parentheses, so the fields are counted from
 * the last `)`). A recycled container starts its processes later than the one it replaced, so a
 * pid that came back under a new process reads differently. `null` where `/proc` cannot say
 * (not Linux, `hidepid`, a process that is gone).
 */
const processStart = (pid) => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return /^\d+$/.test(fields[19] ?? '') ? fields[19] : null;
  } catch {
    return null;
  }
};
const OWN_START = processStart(process.pid);

/**
 * Whether the process that wrote a record is still the one holding its pid. A record that
 * carries no start time (older than this check, or written where `/proc` was unreadable) falls
 * back to the bare pid, and so does a process whose start time cannot be read now.
 */
const holdsPid = (record) => {
  if (!isAlive(record.pid)) {
    return false;
  }
  if (typeof record.procStart !== 'string') {
    return true;
  }
  const current = processStart(record.pid);
  return current == null || current === record.procStart;
};

/** JSON-RPC codes of `McpError` that say nothing about whether the request ran. */
const MCP_TIMEOUT = -32001;
const MCP_CONNECTION_CLOSED = -32000;

/** Same anchored-glob semantics as `packages/api/src/agents/hitl/policy.ts` (`globToRegex`). */
const globToRegex = (pattern) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
const matches = (patterns, name) =>
  Array.isArray(patterns) && patterns.some((p) => globToRegex(p).test(name));

/**
 * Whether the approval policy would pause for one tool of an enabled policy: the SDK's own order
 * (deny, ask, allow, then the mode's fallthrough, which asks unless bypass or dontAsk). A tool it
 * denies never reaches the call, so it is not receipted. Any of the spellings may match, since a
 * pattern can be written against the pre-strip or the current name of a tool. A tool the policy lists in `readCalls`
 * is paused by its arguments (`hitl/readCalls.ts`) whatever the lists say: its call is gated unless `args` are one of its reads. A tool
 * it lists in `askCalls` is gated only for a call whose `args` match one of its rules.
 *
 * @param {{ enabled?: boolean, mode?: string, allow?: string[], deny?: string[], ask?: string[], readCalls?: { tool: string, when: object[] }[], askCalls?: { tool: string, when: object[] }[] } | undefined} policy
 * @param {string[]} names
 * @param {unknown} [args] the arguments of the call
 */
function isGatedByApprovalPolicy(policy, names, args) {
  if (policy?.enabled !== true) {
    return false;
  }
  const candidates = names.filter((n) => typeof n === 'string' && n.length > 0);
  if (candidates.some((n) => matches(policy.deny, n))) {
    return false;
  }
  if (candidates.some((n) => matches(policy.ask, n))) {
    return true;
  }
  const ruled = candidates.map((n) => readCallRules(policy, n)).filter((rules) => rules.length > 0);
  if (ruled.length > 0) {
    return ruled.some((rules) => !isReadCall(rules, args));
  }
  const askRuled = candidates
    .map((n) => askCallRules(policy, n))
    .filter((rules) => rules.length > 0);
  if (askRuled.length > 0) {
    return askRuled.some((rules) => isAskCall(rules, args));
  }
  if (candidates.some((n) => matches(policy.allow, n) || isChatRead(policy, n, args))) {
    return false;
  }
  return policy.mode !== 'bypass' && policy.mode !== 'dontAsk';
}

const canonical = (value) => {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};

const bound = (text) => {
  const s = typeof text === 'string' ? text : '';
  return s.length > MAX_OUTCOME_CHARS ? `${s.slice(0, MAX_OUTCOME_CHARS)}... [cut]` : s;
};

const textOfContent = (content) => {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
};

/**
 * Whether a thrown error proves the request did not run. Only an answer from the server or a
 * refusal before the request leaves counts; a timeout, a closed connection, an abort or an
 * error of unrecognized shape could all have happened after the server acted.
 */
function provesNotRun(error) {
  if (error?.name === 'McpError' && typeof error.code === 'number') {
    return error.code !== MCP_TIMEOUT && error.code !== MCP_CONNECTION_CLOSED;
  }
  return (
    /** A file of the conversation the head could not attach; nothing was sent. */
    error?.name === 'ConversationFileError' ||
    /** A workspace file the head could not read for the call; nothing was sent. */
    error?.name === 'WorkspaceFileError' ||
    error?.name === 'MCPAuthenticationRefreshError' ||
    error?.name === 'MCPAuthenticationRejectedError' ||
    error?.name === 'OpenIDReauthRequiredError' ||
    error?.message === 'OAuth flow initiated - return early' ||
    error?.message === 'Pending OAuth flow reused - return early'
  );
}

/**
 * The words the model gets. They avoid the substrings `_call`'s error mapping reads as a login
 * problem (`401`, `OAuth`, `authentication`), so they reach the model as written.
 */
const unknownText = ({ tool, server, at }) =>
  `${MESSAGE_UNKNOWN_MARK} ${tool} on ${server} was already called with these exact arguments (started ${at}) and never reported back, so it may or may not have gone through. It was not run again. Check the destination (the sent folder, the chat, the channel) and tell the person what you found; if they still want it, the same call is allowed through their next approval.`;
const unreadableText = ({ tool, server }) =>
  `${MESSAGE_UNKNOWN_MARK} The record of earlier attempts of ${tool} on ${server} could not be read, so it is unknown whether this exact call already went through. It was not run. Check the destination and tell the person; if they still want it, the same call is allowed through their next approval.`;
const inFlightText = ({ tool, server }) =>
  `${MESSAGE_UNKNOWN_MARK} ${tool} on ${server} is already running with these exact arguments; wait for its result instead of repeating it.`;
const replayText = ({ tool, server, at, outcome }) =>
  `[replay, not executed] ${tool} on ${server} already ran with these exact arguments at ${at} and was NOT run again. What it reported then: ${outcome || '(nothing)'}\nIf the person wants a second, separate copy, change what it carries, or wait ${WINDOW_MS / 60000} minutes and ask again.`;

/** `/app/data` is the api container's named volume: it outlives a restart or a recreate. */
const defaultDir = () => process.env.MCP_WRITE_RECEIPTS_DIR || '/app/data/mcp-write-receipts';

/**
 * @param {{ dir?: string, now?: () => number }} [options]
 */
function createWriteReceipts({ dir = defaultDir(), now = Date.now } = {}) {
  const inflight = new Set();
  /** The fallback when the disk cannot serve a record: same shape, lost on restart. */
  const memory = new Map();
  let lastPrune = 0;

  /** An identity's directory, one generation's file, and an identity's key in memory. */
  const idDir = (id) => path.join(dir, id);
  const genFile = (id, n) => path.join(idDir(id), generationName(n));
  const keyOf = (id) => id;
  /** A scope pointer's file, which is also its key in memory. */
  const pointerFileOf = (scopeHash) => path.join(dir, SCOPES_DIR, `${scopeHash}.json`);
  const base = (file) => path.relative(dir, file);

  async function writeDisk(file, record) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
      await fs.promises.rename(tmp, file);
    } catch (error) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  const remember = (key, record) => {
    memory.delete(key);
    memory.set(key, record);
    while (memory.size > MAX_MEMORY_RECORDS) {
      memory.delete(memory.keys().next().value);
    }
  };

  /** Disk first; when the disk cannot take it the record lives in memory until restart. */
  async function save(file, key, record) {
    try {
      await writeDisk(file, record);
      memory.delete(key);
    } catch (error) {
      remember(key, record);
      logger.error(
        `[MCP][receipts] Cannot write ${base(file)} (${error?.code ?? 'error'}); kept in memory until the api restarts`,
        error,
      );
    }
  }

  const keptFor = (key) => {
    const kept = memory.get(key) ?? null;
    if (kept && now() - Date.parse(kept.at) > KEEP_MS) {
      memory.delete(key);
      return null;
    }
    return kept;
  };

  /** The memory copy exists only because a disk write failed, so on a tie it is the newer one. */
  const newer = (kept, record) =>
    kept && Date.parse(kept.at) >= Date.parse(record.at) ? kept : record;

  const parse = (raw) => {
    const record = JSON.parse(raw);
    if (!STATES.includes(record?.state) || !Number.isFinite(Date.parse(record.at))) {
      throw new Error('unexpected record shape');
    }
    return record;
  };

  const quarantine = async (file) => {
    logger.error(`[MCP][receipts] Record ${base(file)} is corrupt; quarantining it`);
    await fs.promises.rename(file, `${file}.bad-${now()}`).catch(() => {});
  };

  /** A scope pointer: one file, replaced whole; never a claim, so a plain read is enough. */
  async function loadPointer(file) {
    const kept = keptFor(file);
    let raw;
    try {
      raw = await fs.promises.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.error(
          `[MCP][receipts] Cannot read ${base(file)} (${error?.code ?? 'error'})`,
          error,
        );
      }
      return kept;
    }
    try {
      return newer(kept, parse(raw));
    } catch {
      await quarantine(file);
      return kept;
    }
  }

  /**
   * The newest generation of one identity, or the memory copy when that is newer.
   * `corrupt`: the newest file could not be parsed (quarantined, answered once).
   * `generations`: every number present, for the claim of the next one and for cleanup.
   * A newest file that is listed and gone when it is read (a newer generation won and removed
   * it) is not "no record": the identity is listed again, so the answer is the newer one.
   * @returns {Promise<{ record: object | null, generations: number[], file?: string, corrupt?: true }>}
   */
  async function load(id) {
    const kept = keptFor(keyOf(id));
    let generations = [];
    for (let attempt = 0; attempt < MAX_RELIST; attempt += 1) {
      let names;
      try {
        names = await fs.promises.readdir(idDir(id));
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          logger.error(
            `[MCP][receipts] Cannot list the store (${error?.code ?? 'error'}); it is unavailable, using memory`,
            error,
          );
        }
        return { record: kept, generations: [] };
      }
      generations = names
        .map((name) => GENERATION.exec(name))
        .filter((m) => m != null)
        .map((m) => Number(m[1]))
        .sort((x, y) => x - y);
      if (generations.length === 0) {
        return { record: kept, generations };
      }
      const file = genFile(id, generations[generations.length - 1]);
      let raw;
      try {
        raw = await fs.promises.readFile(file, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') {
          continue;
        }
        logger.error(
          `[MCP][receipts] Cannot read ${base(file)} (${error?.code ?? 'error'})`,
          error,
        );
        return { record: kept, generations };
      }
      try {
        return { record: newer(kept, parse(raw)), generations, file };
      } catch {
        await quarantine(file);
        return { record: null, generations, file, corrupt: true };
      }
    }
    /** Still vanishing after every list: the claim of the next generation is exclusive, so the
     *  call cannot run over a record it failed to read, it decides again on what the winner wrote. */
    return { record: kept, generations };
  }

  async function prune() {
    if (now() - lastPrune < PRUNE_EVERY_MS) {
      return;
    }
    lastPrune = now();
    for (const [key, record] of memory) {
      if (now() - Date.parse(record.at) > KEEP_MS) {
        memory.delete(key);
      }
    }
    /** Removes this module's expired files from one directory; true when none is left. */
    const sweep = async (directory, pattern) => {
      let names;
      try {
        names = await fs.promises.readdir(directory);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          logger.warn(`[MCP][receipts] Could not list ${base(directory)} to prune it`, error);
        }
        return false;
      }
      let left = 0;
      for (const name of names) {
        if (!pattern.test(name)) {
          left += 1;
          continue;
        }
        try {
          const file = path.join(directory, name);
          const stat = await fs.promises.stat(file);
          if (stat.isFile() && Date.now() - stat.mtimeMs > KEEP_MS) {
            await fs.promises.rm(file, { force: true });
          } else {
            left += 1;
          }
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            left += 1;
            logger.warn(`[MCP][receipts] Could not prune ${name}`, error);
          }
        }
      }
      return left === 0;
    };
    let names;
    try {
      names = await fs.promises.readdir(dir);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.warn('[MCP][receipts] Could not list the store to prune it', error);
      }
      return;
    }
    for (const name of names) {
      try {
        const entry = path.join(dir, name);
        if (IDENTITY_DIR.test(name)) {
          if (await sweep(entry, RECORD_FILE)) {
            /** Not empty any more is fine: a call claimed a generation in it meanwhile. */
            await fs.promises.rmdir(entry).catch(() => {});
          }
        } else if (name === SCOPES_DIR) {
          await sweep(entry, POINTER_FILE);
        } else if (LEGACY_FILE.test(name)) {
          const stat = await fs.promises.stat(entry);
          if (stat.isFile() && Date.now() - stat.mtimeMs > KEEP_MS) {
            await fs.promises.rm(entry, { force: true });
          }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          logger.warn(`[MCP][receipts] Could not prune ${name}`, error);
        }
      }
    }
  }

  /**
   * Creates generation `n` of an identity, fully written and exclusively: the temp file is
   * linked into place, so the name appears with its content or not at all, and EEXIST means
   * another call won that generation. Any other error is the disk failing. A directory the
   * prune removed between the `mkdir` and the write is made again once.
   * @returns {Promise<{ won: boolean, file?: string }>}
   */
  async function claim(id, n, record) {
    const target = genFile(id, n);
    const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.promises.mkdir(idDir(id), { recursive: true, mode: 0o700 });
        await fs.promises.writeFile(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
        await fs.promises.link(tmp, target);
        return { won: true, file: target };
      } catch (error) {
        if (error?.code === 'EEXIST') {
          return { won: false };
        }
        if (error?.code === 'ENOENT' && attempt === 0) {
          continue;
        }
        throw error;
      } finally {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
      }
    }
  }

  /** The highest generation present for an identity, 0 when there is none or it cannot be listed. */
  async function newestGeneration(id) {
    const names = await fs.promises.readdir(idDir(id)).catch((error) => {
      if (error?.code === 'ENOENT') {
        return [];
      }
      throw error;
    });
    return names.reduce((top, name) => {
      const m = GENERATION.exec(name);
      return m ? Math.max(top, Number(m[1])) : top;
    }, 0);
  }

  /** Whether a `pending` record belongs to a call that is still running somewhere. */
  const runningElsewhere = (record, age) => {
    if (age > WINDOW_MS) {
      return false;
    }
    if (record.boot === BOOT) {
      return true;
    }
    return record.pid !== process.pid && holdsPid(record);
  };

  /**
   * What the record found for an identity means for this call: `{ replay }`, `{ refuse }`, or
   * `{ claim: true }` when nothing about it stops this call from running.
   */
  async function judge({ found, id, pointerFile, server, tool, callId, again }) {
    const existing = found.record;
    if (!existing) {
      return { claim: true };
    }
    const age = now() - Date.parse(existing.at);
    if (existing.state === 'done') {
      const sameCall = callId != null && existing.toolCallId === callId;
      if (age > WINDOW_MS && !(sameCall && age <= KEEP_MS)) {
        return { claim: true };
      }
      const pointer = await loadPointer(pointerFile);
      const rerun = sameCall || (callId != null && pointer?.ids?.includes(callId));
      if (rerun || !pointer || pointer.last === id) {
        logger.info(`[MCP][receipts] ${server}/${tool}: replayed the outcome from ${existing.at}`);
        return { replay: replayText({ tool, server, at: existing.at, outcome: existing.outcome }) };
      }
      return { claim: true };
    }
    if ((existing.state === 'pending' || existing.state === 'unknown') && age <= KEEP_MS) {
      if (existing.ack) {
        /** The person was told once, so their next approval is the answer: run it. */
        return { claim: true };
      }
      if (existing.state === 'pending' && runningElsewhere(existing, age)) {
        return { refuse: inFlightText({ tool, server }) };
      }
      if (again) {
        /** TENANT-ONLY: the person pressed to send it again, knowing it may arrive twice. */
        return { claim: true };
      }
      logger.warn(
        `[MCP][receipts] ${server}/${tool}: earlier call from ${existing.at} has an unknown outcome`,
      );
      await acknowledge(id, found, existing);
      return { refuse: unknownText({ tool, server, at: existing.at }) };
    }
    return { claim: true };
  }

  /**
   * Marks the newest record of an identity as answered, so the next approval runs. The record is
   * never deleted or rewritten: acknowledging claims the next generation with the same content
   * plus `ack`. The call that wrote the record, if it is still alive somewhere, then finds a newer
   * generation than its own when it settles and does not write over it (`open`'s `settle`).
   */
  async function acknowledge(id, found, existing) {
    const acked = { ...existing, state: 'unknown', ack: true };
    if (memory.has(keyOf(id))) {
      remember(keyOf(id), acked);
    }
    if (found.file == null) {
      return;
    }
    try {
      await claim(id, (found.generations[found.generations.length - 1] ?? 0) + 1, acked);
    } catch (error) {
      remember(keyOf(id), acked);
      logger.error(
        `[MCP][receipts] Cannot acknowledge the record of ${base(found.file)} on disk (${error?.code ?? 'error'}); kept in memory until the api restarts`,
        error,
      );
    }
  }

  async function decide({ id, pointerFile, serverName, toolName, toolCallId, again }) {
    const tool = toolName;
    const server = serverName;
    const callId = CALL_ID.test(String(toolCallId ?? '')) ? String(toolCallId) : null;
    void prune();
    const start = {
      v: 1,
      server,
      tool,
      toolCallId: callId,
      state: 'pending',
      at: new Date(now()).toISOString(),
      pid: process.pid,
      ...(OWN_START == null ? {} : { procStart: OWN_START }),
      boot: BOOT,
    };

    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
      const found = await load(id);
      if (found.corrupt) {
        return { refuse: unreadableText({ tool, server }) };
      }
      const verdict = await judge({ found, id, pointerFile, server, tool, callId, again });
      if (!verdict.claim) {
        return verdict;
      }
      const next = (found.generations[found.generations.length - 1] ?? 0) + 1;
      let claimed;
      try {
        claimed = await claim(id, next, start);
      } catch (error) {
        logger.error(
          `[MCP][receipts] ${server}/${tool}: cannot claim on disk (${error?.code ?? 'error'}); this call is recorded in memory until the api restarts`,
          error,
        );
        remember(keyOf(id), start);
        return { start, file: null, callId };
      }
      if (claimed.won) {
        memory.delete(keyOf(id));
        for (const n of found.generations) {
          void fs.promises.rm(genFile(id, n), { force: true }).catch(() => {});
        }
        return { start, file: claimed.file, callId, generation: next };
      }
    }
    return { refuse: inFlightText({ tool, server }) };
  }

  /**
   * Decides what one gated call does. Returns `{ replay }` (a result to hand back), `{ refuse }`
   * (an error message to throw), or `{ track, observe }`: run the call, pass the promise of its
   * result to `track`, which records the outcome and hands the same result or error back, and
   * give `observe` to the transport as its result observer so a tool-reported error is seen.
   * The identity is reserved in-process before the first await, so two identical calls arriving
   * together cannot both read "no record" and both run.
   */
  async function open(call) {
    const { userId, conversationId, serverName, toolName, toolArguments } = call;
    const scope = JSON.stringify([String(userId), String(conversationId ?? ''), serverName]);
    /** What the arguments only point at (a workspace file's digest) is part of the identity, so the same path with other bytes is another call. Absent, the identity is what it always was. */
    const pointed = call.identityExtra === undefined ? [] : [canonical(call.identityExtra)];
    const id = sha(JSON.stringify([scope, toolName, canonical(toolArguments ?? {}), ...pointed]));
    const key = keyOf(id);
    if (inflight.has(key)) {
      return { refuse: inFlightText({ tool: toolName, server: serverName }) };
    }
    inflight.add(key);
    let handedOff = false;
    try {
      const pointerFile = pointerFileOf(sha(`scope\n${scope}`));
      const decision = await decide({
        id,
        pointerFile,
        serverName,
        toolName,
        toolCallId: call.toolCallId,
        again: call.again,
      });
      if (decision.start == null) {
        return decision;
      }
      handedOff = true;
      let observed;
      const settle = async (state, outcome) => {
        const record = { ...decision.start, state, outcome: bound(outcome) };
        /** Only a write that settled `done` or `unknown` is the latest write of its scope. */
        const moveScope = async () => {
          const old = await loadPointer(pointerFile);
          const ids = [...(old?.ids ?? []), decision.callId].filter(Boolean).slice(-SCOPE_IDS);
          await save(pointerFile, pointerFile, {
            v: 1,
            state: 'scope',
            last: id,
            ids,
            at: new Date(now()).toISOString(),
          });
        };
        if (decision.file == null) {
          if (state !== 'failed') {
            await moveScope();
          }
          remember(key, record);
          void notify(call, { outcome: state });
          return;
        } else {
          /**
           * The outcome replaces this call's own generation, in place: no new name is claimed, so
           * no freed name can be claimed again by a contender that listed the identity earlier.
           * If a newer generation exists (this call was acknowledged as unknown and re-approved,
           * or a later call claimed the identity), the newest record is theirs and this result is
           * not written over it. The newest generation is never deleted.
           */
          try {
            const newest = await newestGeneration(id);
            if (newest > decision.generation) {
              logger.warn(
                `[MCP][receipts] ${call.serverName}/${call.toolName}: a later call has claimed this identity; the outcome of the earlier one is not recorded`,
              );
            } else {
              /**
               * The pointer moves before the record settles: a contender that reads the settled
               * record must already find the pointer naming it, or it takes the record for a
               * superseded one and runs the call a second time.
               */
              if (state !== 'failed') {
                await moveScope();
              }
              await writeDisk(decision.file, record);
              memory.delete(key);
            }
          } catch (error) {
            remember(key, record);
            logger.error(
              `[MCP][receipts] Cannot write the outcome of ${call.serverName}/${call.toolName} (${error?.code ?? 'error'}); kept in memory until the api restarts`,
              error,
            );
          }
        }
        void notify(call, { outcome: state });
      };
      return {
        observe: (raw) => {
          observed = raw;
        },
        track: async (promise) => {
          try {
            let result;
            try {
              result = await promise;
            } catch (error) {
              const unproven = !provesNotRun(error);
              await settle(unproven ? 'unknown' : 'failed', String(error?.message ?? error));
              /** TENANT-ONLY: whoever reads the error, a card included, is told it may have happened. */
              if (unproven && error instanceof Error) {
                error.message = `${MESSAGE_UNKNOWN_MARK} ${error.message}`;
              }
              throw error;
            }
            if (observed?.isError === true) {
              await settle('failed', textOfContent(observed.content));
            } else {
              await settle(
                'done',
                observed ? textOfContent(observed.content) : textOfContent(result?.[0]),
              );
            }
            return result;
          } finally {
            inflight.delete(key);
          }
        },
      };
    } finally {
      if (!handedOff) {
        inflight.delete(key);
      }
    }
  }

  return { open };
}

/**
 * Tells the approval ledger (`approvalLedger.js`) what became of a gated call: the outcome it
 * settled in, with the receipts' own words, or that the receipts withheld it. The ledger never
 * throws, and nothing it does can change what the call does. Callers do not await it, so a slow
 * ledger delays neither the receipt nor the result.
 */
async function notify(call, result) {
  try {
    await call.onOutcome?.(result);
  } catch (error) {
    logger.warn('[MCP][receipts] The approval ledger callback failed', error);
  }
}

/**
 * A call the person approved in the chat card that the receipts do not gate: a browser mount's
 * click or fill is asked by the head's `PreToolUse` hook (`chat-approval-hook.mjs`), not by
 * `toolApproval.ask`, so no receipt is opened for it and, until a later change, nothing ever told the
 * ledger how it ended (42 of 45 rows were still "pending" after four days). Nothing is stored
 * and nothing is refused or replayed here: the call runs as it would, and its end is classified
 * with the receipts' own words and handed to the ledger, `done` for a result, `failed` for a tool
 * error result or an error that proves the request did not run, `unknown` for any other error.
 */
function outcomeOnly(call) {
  let observed;
  return {
    observe: (raw) => {
      observed = raw;
    },
    track: async (promise) => {
      let result;
      try {
        result = await promise;
      } catch (error) {
        void notify(call, { outcome: provesNotRun(error) ? 'failed' : 'unknown' });
        throw error;
      }
      void notify(call, { outcome: observed?.isError === true ? 'failed' : 'done' });
      return result;
    },
  };
}

/** One store per directory, so the in-flight set is shared by every call of this process. */
const stores = new Map();

/**
 * The one entry `_call` uses. `getPolicy` reads `endpoints.agents.toolApproval`; a policy that
 * cannot be read leaves the call as it was before this existed (logged), since there is no way
 * to say it was gated.
 *
 * @param {object} params
 * @param {() => Promise<object | undefined>} params.getPolicy
 * @param {string[]} params.names Every spelling of the tool's key a policy pattern may use
 * @param {boolean} [params.approvedInChat] The person approved this exact call in the chat card.
 *   A call the policy does not gate then still tells the ledger how it ended (`outcomeOnly`)
 */
async function openWriteReceipt({ getPolicy, names, approvedInChat = false, ...call }) {
  let gated = false;
  try {
    gated = isGatedByApprovalPolicy(await getPolicy(), names, call.toolArguments);
  } catch (error) {
    logger.warn(
      `[MCP][receipts] Could not read the approval policy for ${call.serverName}/${call.toolName}; not receipted`,
      error,
    );
  }
  if (!gated) {
    return approvedInChat ? outcomeOnly(call) : { track: (promise) => promise };
  }
  if (typeof call.userId !== 'string' || call.userId.length === 0) {
    /** Without a user the identity would be shared by everyone with no id: not receipted. */
    logger.error(
      `[MCP][receipts] ${call.serverName}/${call.toolName}: no user id on a gated call; running it unprotected`,
    );
    return { track: (promise) => promise };
  }
  const dir = defaultDir();
  if (!stores.has(dir)) {
    stores.set(dir, createWriteReceipts({ dir }));
  }
  const receipt = await stores.get(dir).open(call);
  if (receipt.refuse != null) {
    void notify(call, { withheld: 'refused' });
  } else if (receipt.replay != null) {
    void notify(call, { withheld: 'replay' });
  }
  return receipt;
}

module.exports = {
  WriteReceiptRefusal,
  createWriteReceipts,
  isGatedByApprovalPolicy,
  openWriteReceipt,
  processStart,
  WINDOW_MS,
  KEEP_MS,
};
