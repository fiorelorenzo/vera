/**
 * TENANT-ONLY. Never goes upstream: see docs/head/users-and-roles.md ("Several users: the tenant routes and clients carry the signed-in user", the subscription streams bullet, LOR-963).
 *
 * The long-lived subscription streams this head holds for open tabs: the inbox (`routes/tenant.js`), the live browser state
 * (`routes/tenantBrowser.js`), a run's log (`routes/tenantRuns.js`) and a subagent's activity (`convos.js` through
 * `packages/api/src/agents/subagentActivity.ts`). They never end by themselves, so an update that waits for "no connection
 * open" on the head it is replacing waited its whole cap for them (measured 2026-11-23: 600 s with 15 open, then 600 s
 * again). A stream registers itself here when it opens, and on `SIGUSR2` every one is ended with a normal end of the
 * response; each tab's client opens the stream again (the inbox by its `Last-Event-ID`) and the person notices nothing.
 *
 * What is deliberately not here:
 * - the chat answer stream (`routes/agents/index.js`): an answer being written is the work the update's drain waits for;
 * - the relays of `routes/machinesRemote.js` and `routes/memoryRemote.js`: each is one request of a person's machine passed on
 *   (a browser's screen socket included), not a subscription of a tab, and the one live read it makes of the browser service
 *   (`personsProfiles`) takes the first event and ends by itself;
 * - the WebSocket of the browser's screen (`routes/tenantScreen.js`): short, started by a person on purpose, and work.
 *
 * `armDrainSignal` also writes this process's pid to a fixed file, because the container's PID 1 is not node (docker-init,
 * then npm, then node) and a signal sent to the container would never reach this process: the updater runs
 * `kill -USR2 "$(cat <file>)"` inside it. `SIGUSR2` is otherwise unused here; the handler does not stop serving and does not exit.
 */
const fs = require('node:fs');
const { logger } = require('@librechat/data-schemas');

/** Where the head writes its own pid when it starts listening. The updater (`src/install/update/head-switch.mjs`, `HEAD_PID_FILE`) reads the same path. */
const HEAD_PID_FILE = '/tmp/librechat-head.pid';

/** @type {Set<{ end: () => void }>} */
const open = new Set();

/**
 * Registers a subscription stream; it leaves the registry when its response closes, however that happens.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {() => void} [end] what ends the stream and releases what the handler holds for it (timers, listeners, an upstream
 *   request); defaults to ending the response. It runs at most once, and a throw in it never stops the others from ending.
 * @returns {() => void} removes the stream from the registry (a handler that finishes the stream itself may call it; the response's close does it anyway)
 */
function trackStream(res, end) {
  if (res.destroyed || res.writableEnded) {
    return () => {};
  }
  const entry = {
    end: () => {
      if (end) {
        end();
      } else if (!res.writableEnded) {
        res.end();
      }
    },
  };
  open.add(entry);
  const untrack = () => {
    open.delete(entry);
  };
  res.once('close', untrack);
  return untrack;
}

/** How many subscription streams this process holds now. */
function openStreamCount() {
  return open.size;
}

/**
 * Ends every registered subscription stream with a normal end of response. It leaves the head serving, and chat answer streams are never in the registry.
 * @returns {number} how many were ended
 */
function endSubscriptionStreams() {
  const ended = [...open];
  open.clear();
  for (const entry of ended) {
    try {
      entry.end();
    } catch (error) {
      logger.error('[tenant/streams] a subscription stream did not end cleanly', error);
    }
  }
  logger.info(
    `[tenant/streams] SIGUSR2: ended ${ended.length} subscription stream(s) for the update's drain`,
  );
  return ended.length;
}

/**
 * Writes this process's pid to `file` and ends the subscription streams on `SIGUSR2`. Called once the server listens. A pid file that cannot be written is
 * logged and the signal is still handled: the updater only loses the shortcut and drains as it always did.
 * @param {{ file?: string, proc?: NodeJS.Process }} [options]
 */
function armDrainSignal({ file = HEAD_PID_FILE, proc = process } = {}) {
  try {
    fs.writeFileSync(file, `${proc.pid}\n`);
  } catch (error) {
    logger.warn(`[tenant/streams] could not write ${file}: ${error.message}`);
  }
  proc.on('SIGUSR2', endSubscriptionStreams);
}

module.exports = {
  HEAD_PID_FILE,
  trackStream,
  openStreamCount,
  endSubscriptionStreams,
  armDrainSignal,
};
