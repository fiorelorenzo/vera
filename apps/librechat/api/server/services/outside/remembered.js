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
  if (!response.ok) {
    throw new Error(`the memory gate answered ${response.status}`);
  }
  return response.json();
}

/** `{ saved, removed }` of each access that saved anything, by its id. Nothing where the gate cannot say: the page still lists who is in. */
async function savedBy(person, grantIds) {
  const where = archive(person);
  if (!where || grantIds.length === 0) {
    return new Map();
  }
  try {
    const query = new URLSearchParams(grantIds.map((id) => ['tag', accessTag(id)]));
    const { counts } = await ask(where, `?${query}`);
    return new Map(
      grantIds.flatMap((id) => {
        const count = counts[accessTag(id)];
        return count && count.saved + count.removed > 0 ? [[id, count]] : [];
      }),
    );
  } catch (error) {
    logger.warn(`[outside] what the apps saved could not be counted: ${error.message}`);
    return new Map();
  }
}

/** Removes what the access saved, or puts it back; answers its counts. */
async function change(person, grantId, remove) {
  const where = archive(person);
  if (!where) {
    throw new Error('there is no memory here');
  }
  return ask(where, '', { tag: accessTag(grantId), action: remove ? 'remove' : 'restore' });
}

module.exports = { savedBy, change };
