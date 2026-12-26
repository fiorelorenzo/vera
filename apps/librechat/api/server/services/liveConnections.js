/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Ending a person's access").
 *
 * The long-lived connections a person holds open (the inbox stream, an agent stream, the screen bridge). A connection authenticated once, when it was
 * opened, so ending the person's access has to close it: `closeUser(userId)` runs every close function registered for them. Per process, like the
 * connections themselves.
 */
const byUser = new Map();

/**
 * @param {unknown} userId
 * @param {() => void} close
 * @returns {() => void} unregisters, for when the connection ends by itself
 */
function watch(userId, close) {
  const key = String(userId ?? '');
  if (key === '') {
    return () => undefined;
  }
  const set = byUser.get(key) ?? new Set();
  set.add(close);
  byUser.set(key, set);
  return () => {
    set.delete(close);
    if (set.size === 0 && byUser.get(key) === set) {
      byUser.delete(key);
    }
  };
}

/** Closes every connection of the person; one that throws does not stop the others. @returns {number} how many were closed */
function closeUser(userId) {
  const set = byUser.get(String(userId));
  byUser.delete(String(userId));
  let closed = 0;
  for (const close of set ?? []) {
    try {
      close();
      closed += 1;
    } catch {
      // already gone
    }
  }
  return closed;
}

module.exports = { watch, closeUser };
