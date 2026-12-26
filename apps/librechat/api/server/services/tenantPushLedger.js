/**
 * TENANT-ONLY. What the host's senders keep of each push not yet closed: one file a tag, `sent-tags/<tag>.json`, holding the endpoints that took it
 * (`src/services/notify/push-close.mjs`). A device whose subscription is gone takes no close, and its address is its person's: it leaves the files.
 */
const fs = require('fs');
const path = require('path');

/** Leaves in `<pushDir>/sent-tags` only the endpoints of `subscribed`; a tag no device is left for goes with its file. */
function keepSentEndpoints(pushDir, subscribed) {
  const dir = path.join(pushDir, 'sent-tags');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return;
    }
    throw error;
  }
  for (const name of names.filter((each) => each.endsWith('.json'))) {
    const file = path.join(dir, name);
    let entry;
    try {
      entry = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      /** Claimed by a close in the meantime, or never a record. */
      if (error.code === 'ENOENT' || error instanceof SyntaxError) {
        continue;
      }
      throw error;
    }
    const endpoints = Array.isArray(entry?.endpoints) ? entry.endpoints : [];
    const kept = endpoints.filter((endpoint) => subscribed.has(endpoint));
    if (kept.length === endpoints.length) {
      continue;
    }
    if (kept.length === 0) {
      fs.rmSync(file, { force: true });
      continue;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...entry, endpoints: kept }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
}

module.exports = { keepSentEndpoints };
