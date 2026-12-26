/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Who is in".
 *
 * What each access of an app saved into its person's own archive: how much, removing it and putting it back, all done by the memory
 * gate (`src/services/memory-gate/forgotten.mjs`) on the access's own tag.
 */
const { logger } = require('@librechat/data-schemas');
const tenantAccess = require('~/server/services/tenantAccess');
const { memoryGate, accessTag } = require('./functions');

const TIMEOUT_MS = 60_000;

/** The gate's address of the person's own archive, or null where there is no memory. */
function archive(person) {
  const gate = memoryGate();
  const bank = tenantAccess.bankOf(person);
  return gate && bank
    ? { url: `${gate.origin}/remembered/${encodeURIComponent(bank)}`, key: gate.key }
    : null;
}

/** How many accesses one request of the gate takes. */
const AT_ONCE = 50;

async function ask({ url, key }, query = '', body) {
  const response = await fetch(`${url}${query}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${key}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 409) {
    throw Object.assign(new Error('the other one is under way'), { busy: true });
  }
  if (response.status === 423) {
    throw Object.assign(new Error('the memory is paused'), { paused: true });
  }
  if (!response.ok) {
    throw new Error(`the memory gate answered ${response.status}`);
  }
  return { status: response.status, body: await response.json() };
}

/**
 * What each access saved, by its id: `{ saved, removed, saving, working?, failed? }`, only where there is something to say, and
 * `{ paused: true }` for each while the person has their memory off. Nothing where the gate cannot say: the page still lists who is in.
 */
async function savedBy(person, grantIds) {
  const where = archive(person);
  if (!where || grantIds.length === 0) {
    return new Map();
  }
  try {
    const found = new Map();
    for (let from = 0; from < grantIds.length; from += AT_ONCE) {
      const some = grantIds.slice(from, from + AT_ONCE);
      const query = new URLSearchParams(some.map((id) => ['tag', accessTag(id)]));
      const { counts } = (await ask(where, `?${query}`)).body;
      for (const id of some) {
        const count = counts[accessTag(id)];
        if (
          count &&
          (count.saved + count.removed > 0 || count.saving || count.working || count.failed)
        ) {
          found.set(id, count);
        }
      }
    }
    return found;
  } catch (error) {
    if (error.paused) {
      return new Map(grantIds.map((id) => [id, { paused: true }]));
    }
    logger.warn(`[outside] what the apps saved could not be counted: ${error.message}`);
    return new Map();
  }
}

/** Removes what the access saved, or puts it back: `{ status, body }`, 202 while it is still at it. */
async function change(person, grantId, remove) {
  const where = archive(person);
  if (!where) {
    throw new Error('there is no memory here');
  }
  return ask(where, '', { tag: accessTag(grantId), action: remove ? 'remove' : 'restore' });
}

module.exports = { savedBy, change };
