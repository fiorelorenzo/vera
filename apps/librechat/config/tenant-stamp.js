/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("Keeping tenants apart").
 *
 * The collections of the head's database, judged one by one: which carry the tenant (`SCOPED`) and which do not, each with why
 * (`OUTSIDE`). `stampTenant` gives the installation's tenant to every record of a scoped collection that has none, which is what
 * a record written before isolation was on looks like. It only adds the field: a release from before reads the records as
 * it did, and running it again changes nothing.
 *
 * Plain Node on a MongoDB `Db`, requiring nothing: the head runs it at every start, and the update's migration reads this file
 * as text and runs it inside the head that is running, which may be an older release (`src/install/update/migrations.mjs`).
 */

/** Every record names its tenant; a query carries it (the isolation plugin, or `tenantMatch` for a native query). */
const SCOPED = [
  // the head's and LibreChat's models with the isolation plugin
  'accessroles',
  'aclentries',
  'actions',
  'agentapikeys',
  'agentcategories',
  'agentchannels',
  'agentqueuedturns',
  'agentqueuedturnsequences',
  'agents',
  'agenttriggerdeliveries',
  'agenttriggerlanesequences',
  'agenttriggeruserpurges',
  'approvaldecisions',
  'assistants',
  'balances',
  'banners',
  'channelfeedbackevents',
  'channelfeedbacks',
  'channelidentities',
  'channellanes',
  'channelreplies',
  'channelruns',
  'chatprojects',
  'codeenvironments',
  'configs',
  'conversations',
  'conversationtags',
  'files',
  'groups',
  'hooksettings',
  'initiativechecks',
  'keys',
  'machinecalls',
  'machinepairings',
  'machines',
  'matters',
  'mcpnames',
  'mcpservers',
  'memoryentries',
  'messages',
  'passkeys',
  'pluginauths',
  'presets',
  'promptgroups',
  'prompts',
  'roles',
  'scheduleruns',
  'schedules',
  'sessions',
  'sharedlinks',
  'skilldeletions',
  'skillfiles',
  'skills',
  'skilluploadintents',
  'slackinstallgenerations',
  'slackinstalls',
  'slackroutes',
  'slackthreadroutes',
  'slackworkspaces',
  'storedresponses',
  'subagentcontents',
  'tokens',
  'toolapprovalgrants',
  'toolcalls',
  'toolfavorites',
  'transactions',
  'users',
  // Vera's own models
  'tenantaccessendeds',
  'tenantaddresschanges',
  'tenanterasures',
  'tenantguests',
  'tenantinviteds',
  'tenantmailsends',
  'tenantoutsideaccesses',
  'tenantoutsideasks',
  'tenantoutsidecalls',
  'tenantoutsidechoices',
  'tenantoutsidestates',
  'tenantprogramkeys',
  'tenantprogramruns',
  'tenantsignindevices',
  // native collections, of the head and of the services (`src/services`)
  'quickprompts',
  'tenantsharedprojects',
  'veragithubaccounts',
  'veragithubflows',
  'veraplans',
  // the settings of each tenant, their revisions and files (the host's database store)
  'verasettings',
  'verasettingsfiles',
  'verasettingsrevisions',
  // control plane with the tenant written into every query by its own methods; see `stampGrants`
  'systemgrants',
];

/** Collections that carry no tenant of the installation's, each with the reason. */
const OUTSIDE = {
  auditlogs:
    'an append-only hash chain, one per tenant and one for the platform, read by its chain key; a tenant cannot be written into an entry without breaking its hash',
  channelscopes: 'deletion fences with no content, keyed by a hash that already holds the tenant',
  openidrefreshflights:
    'seconds-long coordination of a sign-in refresh, keyed by a hash of the token',
  refreshtokenbridges: 'its methods write the tenant into every query themselves; lives seconds',
  resourcelocks: 'seconds-long leases, keyed by the id of the record they lock',
  responsescopes:
    'admission anchors with no content, keyed by a hash of the owner, their tenant included',
  skillsynccredentials:
    "the installation's own GitHub credentials for skill sync, one set for the whole head",
  skillsyncstatuses:
    "its methods write the tenant into every query themselves; a source of the head's own file has none on purpose",
  agent_checkpoints:
    "a run's saved state, keyed by conversation id and by an owner namespace that holds the tenant",
  agent_checkpoint_writes: 'the same, for its pending writes',
  agent_checkpoint_stores: 'the same, its store',
  agent_checkpoint_deletions: 'which of them are being deleted, by the same keys',
  agent_paused_jobs: 'keyed by stream and person; a paused run records its tenant itself',
  mcp_last_tool_lists:
    'what a server last listed, keyed by person and server, by an account id unique across tenants; its pruning is installation-wide',
  mcp_authorization_fence_retries: 'retries of a sign-out, keyed by person',
  tenantaddresses:
    'every address an account has had, read across tenants on purpose: an address another account anywhere had is never matched by an erasure',
  tenanterasedaccounts: 'opaque ids of erased accounts, which name nobody',
  tenanterasurelocks: 'the one erasure lease of the installation',
  tenantoutsidekeys: "the installation's signing keys for apps let in from outside",
  verasessions: 'company sign-in sessions, encrypted, keyed by a random id only its cookie holds',
  logs: 'bans and violation counts, keyed by account id or address of the machine',
  keyv: 'the cache, keyed by the caller, which adds the tenant where a value differs by it',
  librechatCredentialMetadata: "the installation's check of its own encryption key",
  __transaction_test__: 'a probe of whether the database has transactions',
  projects: "upstream's project records from before access lists, read only by its migrations",
};

/** A tenantless record: the field absent, `null` or empty. */
const UNSTAMPED = { tenantId: { $in: [null, ''] } };

/**
 * The ADMIN role's platform grants are seeded without a tenant and apply to every one, so they keep none. Every other grant was
 * given inside this installation: without its tenant, the role sync could never take it back (a revoke names one scope).
 */
const stampGrants = { $nor: [{ principalType: 'role', principalId: 'ADMIN' }] };

/**
 * Which tenantless records of `name` belong to the installation. The head seeds its default roles without a tenant at every
 * start, as templates of the platform; a tenant's own role of a name is the one in use, so a tenantless role is the
 * installation's only while its tenant has none of that name, which is every role of an installation from before.
 */
async function unstampedOf(collection, name, tenantId) {
  if (name === 'systemgrants') {
    return { ...UNSTAMPED, ...stampGrants };
  }
  if (name === 'roles') {
    return { ...UNSTAMPED, name: { $nin: await collection.distinct('name', { tenantId }) } };
  }
  return UNSTAMPED;
}

/**
 * @param {import('mongodb').Db} db
 * @param {string} tenantId
 * @returns {Promise<{ stamped: Record<string, number>, refused: Record<string, number> }>} `stamped` per collection, only those
 * where something changed; `refused` counts records a unique index would not take (the same record written both ways), which
 * stay as they were.
 */
async function stampTenant(db, tenantId) {
  if (typeof tenantId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(tenantId)) {
    throw new Error(`not a tenant id: ${JSON.stringify(tenantId)}`);
  }
  const stamped = {};
  const refused = {};
  const set = { $set: { tenantId } };
  for (const name of SCOPED) {
    const collection = db.collection(name);
    const filter = await unstampedOf(collection, name, tenantId);
    try {
      const { modifiedCount } = await collection.updateMany(filter, set);
      if (modifiedCount > 0) {
        stamped[name] = modifiedCount;
      }
    } catch (error) {
      if (error?.code !== 11000) {
        throw error;
      }
      // One record a unique index refuses stops the batch: the rest are stamped one by one.
      for await (const { _id } of collection.find(filter, { projection: { _id: 1 } })) {
        try {
          const { modifiedCount } = await collection.updateOne({ _id, ...UNSTAMPED }, set);
          stamped[name] = (stamped[name] ?? 0) + modifiedCount;
        } catch (inner) {
          if (inner?.code !== 11000) {
            throw inner;
          }
          refused[name] = (refused[name] ?? 0) + 1;
        }
      }
    }
  }
  return { stamped, refused };
}

module.exports = { SCOPED, OUTSIDE, stampTenant };
