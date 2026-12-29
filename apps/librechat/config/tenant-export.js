/**
 * TENANT-ONLY. Run inside the head's container by `veractl export`: the export of the whole installation, or of one person whose
 * access ended (`--person <address>`), asked for here, written in the audit log and prepared by the running head's export job, as a
 * person's own is (`tenantExport.js`): a restart, of the head or of this, loses nothing. It prints one
 * `VERA_RESULT {json}` line with the archive's path; `--drop <ref>` removes it once the operator has taken it.
 */
const path = require('path');
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const { installationTenantId } = require('@librechat/data-schemas');
const connect = require('./connect');

const option = (name) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};

/** How long one preparation is waited for before the operator is told to ask again. */
const WAIT_MS = 6 * 60 * 60_000;
const POLL_MS = 5_000;

async function main() {
  await connect();
  require('~/db/models');
  const { findUser, recordAuditEntry } = require('~/models');
  const { isAccessEnded } = require('~/server/services/accessEnded');
  const { tenantAccess } = require('~/server/services/tenantAccess');
  const paths = require('~/config/paths');
  const { defaultExports, installationKey } = require('~/server/services/tenantExport');
  const exports_ = defaultExports();

  const drop = option('--drop');
  if (drop) {
    await exports_.drop(drop);
    return {};
  }

  const email = String(tenantAccess()?.owner ?? '').toLowerCase();
  const owner = await findUser({ email });
  if (!owner) {
    throw new Error('the owner has no account yet: they sign in once first');
  }
  let subject;
  const person = option('--person');
  if (person) {
    const user = await findUser({ email: person.trim().toLowerCase() });
    if (!user || !isAccessEnded(user)) {
      throw new Error(`no account with the address ${person} has had its access ended`);
    }
    subject = String(user._id);
  }

  /* No export without its line: it is written before one is asked for, and nothing is asked for where it cannot be. */
  await recordAuditEntry(
    {
      action: 'user.data_exported',
      actor: { type: 'system', name: 'veractl export' },
      target: subject
        ? { type: 'user', id: subject, name: person }
        : { type: 'tenant', name: 'the whole installation' },
      tenantId: installationTenantId(),
    },
    { failClosed: true },
  );
  const key = installationKey(installationTenantId());
  const asked = await exports_.request(key, {
    requestedBy: String(owner._id),
    ...(subject ? { subject } : {}),
  });
  if (!asked.ok) {
    throw new Error(
      asked.code === 'another_running'
        ? 'another export of the installation is being prepared: ask again when it is over'
        : asked.code,
    );
  }

  const until = Date.now() + WAIT_MS;
  for (;;) {
    const status = await exports_.view(key);
    if (status.state === 'ready') {
      return {
        ref: asked.ref,
        file: path.join(paths.exports, `${asked.ref}.zip`),
        skipped: status.skipped,
      };
    }
    if (status.state !== 'queued' && status.state !== 'preparing') {
      const why = status.failure ? ` at ${status.failure.part} (${status.failure.code})` : '';
      throw new Error(`the export ${status.state}${why}: the head's log says more`);
    }
    if (Date.now() > until) {
      throw new Error('the export did not finish in time: run the command again to take it up');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

main().then(
  (result) => {
    console.log(`VERA_RESULT ${JSON.stringify(result)}`);
    process.exit(0);
  },
  (error) => {
    console.error(error.message);
    process.exit(1);
  },
);
