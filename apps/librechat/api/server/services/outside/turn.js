/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, rule R2.
 *
 * One at a time, on every head: a limit counts what is on the record when a claim is made, so a claim is written and counted while
 * no other of the same kind for the same person is. Their ids cannot say which came first: two ids of one second made by two
 * processes compare by each process's random part.
 */
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const db = require('~/models');

/** A head that dies in its turn frees it after `ttlMs`; a claim that does not get one within `waitMs` fails. */
const TURN = Object.freeze({ ttlMs: 10_000, waitMs: 5_000, againMs: 10 });

async function claimInTurn(key, run) {
  const turn = { key, ownerId: randomUUID() };
  const until = Date.now() + TURN.waitMs;
  while (!(await db.acquireResourceLock({ ...turn, ttlMs: TURN.ttlMs }))) {
    if (Date.now() >= until) {
      throw new Error('no turn to claim a place');
    }
    await sleep(TURN.againMs);
  }
  try {
    return await run();
  } finally {
    await db.releaseResourceLock(turn);
  }
}

module.exports = { claimInTurn };
