/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Erasing a person").
 *
 * The head's part of erasing a person, run by `tenantErasure.js` once every service has erased its own: the projects ever shared pass
 * to the owner, their search documents go, the account cascade upstream has runs (`UserController.eraseAccount`), and a sweep by
 * account id then takes what the cascade does not walk, their sessions, files, push devices and their name in the audit log. Then
 * each store is asked again what it still holds, and says it is done only when that is nothing. Every step is by account id and safe
 * to run again; an address is used only when it is theirs alone (`person.addresses`). The stores it answers for are those of
 * `src/erasure/registry.mjs` with `by: "head"`, which also lists what each holds.
 *
 * A sweep by account id takes no tenant filter, on purpose: an id is one account's in one tenant, and a record of theirs written
 * with no tenant (by an older release, or by a system pass) goes too. What is matched by an address carries the tenant of the job,
 * since another tenant may hold records of the same address.
 */
const { tenantMatch } = require('@librechat/data-schemas');
const ACCOUNT_ID = /^[0-9a-f]{24}$/;

/** Store → model name → the fields that name the account: every record that is the person's alone. */
const SWEEP = {
  account: {
    Session: ['user'],
    Passkey: ['user'],
    Token: ['userId'],
    Key: ['userId'],
    PluginAuth: ['userId'],
    AgentApiKey: ['userId'],
    RefreshTokenBridge: ['userId'],
    HookSettings: ['user'],
    Config: ['principalId'],
    AgentTriggerUserPurge: ['_id'],
  },
  chats: {
    Conversation: ['user'],
    Message: ['user'],
    File: ['user'],
    ToolCall: ['user'],
    SharedLink: ['user'],
    ConversationTag: ['user'],
    Preset: ['user'],
    ToolFavorite: ['user'],
    MemoryEntry: ['userId'],
    Matter: ['user'],
    InitiativeCheck: ['user'],
    Schedule: ['user'],
    ScheduleRun: ['user'],
    AgentQueuedTurn: ['user'],
    AgentQueuedTurnSequence: ['user'],
    AgentTriggerDelivery: ['user'],
    AgentTriggerLaneSequence: ['user'],
    ApprovalDecision: ['user'],
    ToolApprovalGrant: ['user'],
    SubagentContent: ['user'],
    StoredResponse: ['userId', 'ownerId'],
  },
  /** The agents they made for themselves: theirs alone, so swept rather than passed on. */
  creations: { PersonAgent: ['user'] },
  grants: { AclEntry: ['principalId'], SystemGrant: ['principalId'], VeraMembership: ['userId'] },
  usage: { Transaction: ['user'], Balance: ['user'] },
  machines: { Machine: ['user'], MachinePairing: ['user'], MachineCall: ['user'] },
  channels: {
    ChannelIdentity: ['userId'],
    ChannelRun: ['userId', 'principal.userId'],
    ChannelLane: ['userId'],
    ChannelReply: ['principalId'],
    ChannelFeedback: ['principalId', 'mapping.principalId'],
    ChannelFeedbackEvent: ['principalId', 'mapping.principalId'],
    /** Slack installations and thread routes of theirs are the cascade's (`eraseChannelPersistenceForUser`). */
  },
};

/** The same, for the collections kept with no model. */
const RAW_SWEEP = {
  account: {
    mcp_authorization_fence_retries: ['userId'],
    tenantsignindevices: ['userId'],
    /** Mails they caused to guests; what was mailed to them is swept by address below. */
    tenantmailsends: ['by'],
    /** The apps they let in (`outside/`): the cascade removes them (`eraseOutsideUser`), this is what finds one left over. */
    tenantoutsideaccesses: ['userId'],
    tenantoutsidechoices: ['userId'],
    tenantoutsidestates: ['accountId'],
    tenantoutsidecalls: ['userId'],
    tenantprogramkeys: ['userId'],
  },
  chats: { quickprompts: ['user'], agent_paused_jobs: ['userId'], mcp_last_tool_lists: ['userId'] },
};

/** What the person made and may share: the cascade deletes what is theirs alone, and what others co-own stays without their name. */
const CREATIONS = {
  Agent: 'author',
  Prompt: 'author',
  PromptGroup: 'author',
  Skill: 'author',
  MCPServer: 'author',
  Assistant: 'user',
  Action: 'user',
  CodeEnvironment: 'createdBy',
};
const NAMED_AUTHOR = ['PromptGroup', 'Skill', 'Agent'];

const done = (count, passedOn = 0) => ({
  state: count + passedOn > 0 ? 'done' : 'nothing',
  ...(count > 0 ? { count } : {}),
  ...(passedOn > 0 ? { passedOn } : {}),
});

/**
 * What is matched by an address is the job's tenant's, or a record of it written with no tenant: by a release from before, and
 * held that way by a unique index beside the stamped one (`config/tenant-stamp.js`).
 */
const ofPerson = () => {
  const { tenantId } = tenantMatch('Erasing by address');
  return tenantId ? { tenantId: { $in: [tenantId, null, ''] } } : {};
};

/** Whether a stored value is, somewhere in it, exactly one of these. */
function names(value, wanted) {
  if (typeof value === 'string') {
    return wanted.has(value) || wanted.has(value.toLowerCase());
  }
  if (value === null || typeof value !== 'object') {
    return false;
  }
  return Object.values(value).some((item) => names(item, wanted));
}

/**
 * @param {{
 *   mongoose: typeof import('mongoose'),
 *   ownerAccountId: () => Promise<string | null>,
 *   eraseAccount: (userId: string) => Promise<boolean>,
 *   revokeConnectorTokens: (userId: string) => Promise<{ failed: number, shared: number }>,
 *   forgetPushState: (userId: string) => number | Promise<number>,
 *   redactAudit: (person: { userId: string, addresses: string[], opaque: string }) => Promise<number>,
 *   records: typeof import('./tenantErasureRecords'),
 *   search: { erase: (userId: string) => Promise<number>, count: (userId: string) => Promise<number> },
 *   files: { erase: Function, count: Function },
 *   exports: { erase: (userId: string) => Promise<number>, count: (userId: string) => Promise<number> },
 *   decrypt: (value: string) => string,
 *   forgetOpenings: (userId: string) => Promise<number>,
 *   handOnTeams: (userId: string) => Promise<unknown>,
 *   handOnTeamProjects: (userId: string) => Promise<unknown>,
 * }} deps `eraseAccount` runs the upstream cascade and answers whether there was an account; `revokeConnectorTokens` answers how many
 *   providers would not take a revocation and how many grants were left because another person uses them
 */
function createHeadEraser(deps) {
  const { mongoose, records } = deps;

  const modelOf = (name) => {
    const model = mongoose.models[name];
    if (!model) {
      throw new Error(`no model ${name} to erase from`);
    }
    return model;
  };
  /** A collection with no model of its own, or whose model is registered only on first use. */
  const raw = (name) => mongoose.connection.collection(name);
  const gone = async (collection, filter) =>
    (await collection.deleteMany(filter)).deletedCount ?? 0;

  /**
   * What the instructions of their projects said before, where the project goes: all of theirs but those of `kept` and of a
   * team, so that a version whose project is already gone goes too.
   */
  async function forgetVersions(userId, kept) {
    const teamOwned = await modelOf('ChatProject').collection.distinct('_id', {
      user: userId,
      teamId: { $ne: null },
    });
    await modelOf('VeraProjectVersion').collection.deleteMany({
      user: userId,
      projectId: { $nin: [...kept, ...teamOwned] },
    });
  }

  /**
   * Their chat projects that were ever shared pass to the owner, so the cascade, which deletes every project of theirs, leaves them.
   * Which ones is written in the tally before they move: afterwards nothing says they were theirs.
   * @returns {Promise<void>}
   */
  async function passOnProjects(userId, tally, keepTally) {
    const ChatProject = modelOf('ChatProject');
    const AclEntry = modelOf('AclEntry');
    const owned = await ChatProject.collection
      .find({ user: userId, teamId: null }, { projection: { _id: 1 } })
      .toArray();
    if (owned.length === 0) {
      await forgetVersions(userId, []);
      return;
    }
    const granted = await AclEntry.collection.distinct('resourceId', {
      resourceType: 'project',
      resourceId: { $in: owned.map((project) => project._id) },
    });
    await records.rememberShared(granted);
    const once = await records.everShared(owned.map((project) => project._id));
    const shared = owned.map((project) => project._id).filter((id) => once.has(String(id)));
    await records.forgetShared(
      owned.map((project) => project._id).filter((id) => !once.has(String(id))),
    );
    await forgetVersions(userId, shared);
    if (shared.length === 0) {
      return;
    }
    const heir = await deps.ownerAccountId();
    if (!heir || heir === userId) {
      throw new Error('there is no owner account to pass the shared projects to');
    }
    tally.shared = [...new Set([...(tally.shared ?? []), ...shared.map(String)])];
    await keepTally();
    const kept = new Set(shared.map(String));
    const orphaned = owned.map((project) => String(project._id)).filter((id) => !kept.has(id));
    /*
     * What their instructions said before goes to the same owner, and first: a run cut here finds the projects still theirs
     * and does both again, where one that had moved the projects would find nothing to move the versions by.
     */
    await modelOf('VeraProjectVersion').collection.updateMany(
      { projectId: { $in: shared } },
      { $set: { user: heir } },
    );
    await ChatProject.collection.updateMany(
      { _id: { $in: shared }, parentProjectId: { $in: orphaned } },
      { $unset: { parentProjectId: '' } },
    );
    await ChatProject.collection.updateMany(
      { _id: { $in: shared } },
      /** The tracker links name accounts of the person's that are erased with them. */
      { $set: { user: heir }, $unset: { trackerLinks: '' } },
    );
    await AclEntry.collection.deleteMany({
      resourceType: 'project',
      resourceId: { $in: shared },
      principalId: { $in: [heir, new mongoose.Types.ObjectId(heir)] },
    });
  }

  /** Company sign-in's sessions that are theirs: their content is encrypted, so each is opened to see whose it is. */
  async function theirSessions(userId, addresses) {
    const wanted = new Set([userId, ...addresses]);
    const found = [];
    for await (const session of raw('verasessions').find({})) {
      let content;
      try {
        content = JSON.parse(deps.decrypt(session.data));
      } catch {
        /** Written under another key: nobody can open it, the head included. */
        continue;
      }
      if (names(content, wanted)) {
        found.push(session._id);
      }
    }
    return found;
  }

  /** The bans and violation notes kept by account id (and by address of the machine, naming the account inside). */
  async function theirBans(userId) {
    const found = [];
    for await (const entry of raw('logs').find({})) {
      let value = entry.value;
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value);
        } catch {
          value = null;
        }
      }
      if (String(entry.key).endsWith(`:${userId}`) || value?.value?.user_id === userId) {
        found.push(entry._id);
      }
    }
    return found;
  }

  /** Where their name or contact is still on something that stays. */
  async function scrubCreations({ userId, addresses, opaque }, either) {
    for (const name of NAMED_AUTHOR) {
      await modelOf(name).collection.updateMany(either(['author']), {
        $set: { authorName: opaque },
      });
    }
    const Agent = modelOf('Agent').collection;
    const author = either(['author']);
    const mine = { $in: [null, '', ...addresses] };
    await Agent.updateMany(
      { ...author, 'versions.authorName': { $exists: true } },
      { $set: { 'versions.$[version].authorName': opaque } },
      { arrayFilters: [{ 'version.authorName': { $exists: true } }] },
    );
    await Agent.updateMany(
      { 'versions.updatedBy': { $in: [userId, new mongoose.Types.ObjectId(userId)] } },
      { $unset: { 'versions.$[version].updatedBy': '' } },
      {
        arrayFilters: [
          { 'version.updatedBy': { $in: [userId, new mongoose.Types.ObjectId(userId)] } },
        ],
      },
    );
    await Agent.updateMany(
      { ...author, support_contact: { $exists: true }, 'support_contact.email': mine },
      { $unset: { support_contact: '' } },
    );
    await Agent.updateMany(
      {
        ...author,
        'versions.support_contact': { $exists: true },
        'versions.support_contact.email': mine,
      },
      { $unset: { 'versions.$[version].support_contact': '' } },
      { arrayFilters: [{ 'version.support_contact.email': mine }] },
    );
    /** Named as the contact of somebody else's agent of the tenant, by an address that is theirs alone. */
    const tenant = ofPerson();
    await Agent.updateMany(
      { ...tenant, 'support_contact.email': { $in: addresses } },
      { $unset: { support_contact: '' } },
    );
    await Agent.updateMany(
      { ...tenant, 'versions.support_contact.email': { $in: addresses } },
      { $unset: { 'versions.$[version].support_contact': '' } },
      { arrayFilters: [{ 'version.support_contact.email': { $in: addresses } }] },
    );
  }

  /** The avatars of the agents of theirs that stay: files in their folder that belong to the agent. */
  async function keptAvatars(either) {
    const agents = await modelOf('Agent')
      .collection.find(
        { ...either(['author']), 'avatar.filepath': { $exists: true } },
        { projection: { avatar: 1 } },
      )
      .toArray();
    return agents.map((agent) => String(agent.avatar.filepath));
  }

  return async function eraseHead({
    userId,
    email,
    addresses,
    opaque,
    tenantId: jobTenantId,
    devices = 0,
    unrevoked,
    keepUnrevoked,
    /**
     * What earlier runs of this erasure found or removed, kept until their results are written down: a run cut half way and taken up
     * again finds only what is left, so it counts from here.
     */
    tally = {},
    keepTally = async () => {},
  }) {
    /** A malformed id would match nothing at best and every record with no owner at worst. */
    if (!ACCOUNT_ID.test(userId) || !email || !Array.isArray(addresses) || !opaque) {
      throw new Error('erasure needs the account id, address and opaque id');
    }
    const ids = [userId, new mongoose.Types.ObjectId(userId)];
    const either = (fields) => ({ $or: fields.map((field) => ({ [field]: { $in: ids } })) });
    /** Counted before it goes: a later run counts what is left, never more. */
    const found = (key, count) => {
      tally[key] = Math.max(tally[key] ?? 0, count);
    };
    /** What a step says it removed: a later run no longer finds it, so the runs add up. */
    const removed = async (key, count) => {
      if (count > 0) {
        tally[key] = (tally[key] ?? 0) + count;
        await keepTally();
      }
    };
    const each = (specs, rawSpecs) => [
      ...Object.entries(specs ?? {}).map(([name, fields]) => [modelOf(name).collection, fields]),
      ...Object.entries(rawSpecs ?? {}).map(([name, fields]) => [raw(name), fields]),
    ];
    const countStore = async (store) => {
      let count = 0;
      for (const [collection, fields] of each(SWEEP[store], RAW_SWEEP[store])) {
        count += await collection.countDocuments(either(fields));
      }
      return count;
    };
    const sweepStore = async (store) => {
      for (const [collection, fields] of each(SWEEP[store], RAW_SWEEP[store])) {
        await gone(collection, either(fields));
      }
    };
    const made = async () => {
      let count = await countStore('creations');
      for (const [name, field] of Object.entries(CREATIONS)) {
        count += await modelOf(name).collection.countDocuments(either([field]));
      }
      return count;
    };
    const user = await modelOf('User').collection.findOne(
      { _id: ids[1] },
      { projection: { tenantId: 1 } },
    );
    /** Their files sit under the tenant's prefix, and a run taken up after the account row is gone has only the job to name it. */
    const tenantId = user?.tenantId ?? jobTenantId;

    /** Before any step: the connector revocation and the cascade remove rows these count. */
    for (const store of Object.keys(SWEEP)) {
      found(store, await countStore(store));
    }
    found('creations', await made());
    found('user', user ? 1 : 0);
    await keepTally();

    const results = {};
    /* What a team owns leaves their hands first, while their account and their files still say what is theirs. */
    await deps.handOnTeamProjects(userId);
    await passOnProjects(userId, tally, keepTally);
    results['shared-projects'] = done(0, tally.shared?.length ?? 0);
    /** Before the cascade: while the rows are there, a failure here is found again. */
    await removed('indexed', await deps.search.erase(userId));
    const revocations = await deps.revokeConnectorTokens(userId, {
      unrevoked,
      keep: keepUnrevoked,
    });
    const kept = await keptAvatars(either);

    await deps.eraseAccount(userId);
    /* A team they alone owned passes on while their memberships still say which. */
    await deps.handOnTeams(userId);
    for (const store of Object.keys(SWEEP)) {
      await sweepStore(store);
    }

    const sessions = await theirSessions(userId, addresses);
    const bans = await theirBans(userId);
    found('sessions', sessions.length);
    found('bans', bans.length);
    await keepTally();
    if (sessions.length > 0) {
      await gone(raw('verasessions'), { _id: { $in: sessions } });
    }
    if (bans.length > 0) {
      await gone(raw('logs'), { _id: { $in: bans } });
    }
    const invitations = raw('tenantinviteds');
    const mails = raw('tenantmailsends');
    await removed('invited', await gone(invitations, { ...ofPerson(), email: { $in: addresses } }));
    await removed('mailed', await gone(mails, { ...ofPerson(), to: { $in: addresses } }));
    await removed('addressChanges', await gone(raw('tenantaddresschanges'), { userId }));
    const notRevoked = revocations.failed > 0 ? 'not_revoked' : undefined;
    const sharedGrant = revocations.shared > 0 ? 'shared_provider' : undefined;
    /** Access that stays at a provider is not "done": the record says why. */
    const stillGranted = notRevoked ?? sharedGrant;
    results.account = {
      ...done(
        ['account', 'sessions', 'bans', 'invited', 'mailed', 'addressChanges', 'user'].reduce(
          (sum, key) => sum + (tally[key] ?? 0),
          0,
        ),
      ),
      ...(stillGranted ? { state: 'kept', detail: stillGranted } : {}),
    };

    await removed('files', await deps.files.erase(userId, { tenantId, kept }));
    results.chats = done(tally.chats + (tally.files ?? 0) + (tally.indexed ?? 0));
    /** The copy of their data they asked for, if one waits or is being made. */
    await removed('exports', await deps.exports.erase(userId));
    results['data-export'] = done(tally.exports ?? 0);

    await scrubCreations({ userId, addresses, opaque }, either);
    const remaining = await made();
    results.creations = done(Math.max(0, tally.creations - remaining), remaining);

    const Group = modelOf('Group').collection;
    const groups = await Group.updateMany({ memberIds: userId }, { $pull: { memberIds: userId } });
    await removed('groups', groups.modifiedCount ?? 0);
    await modelOf('AclEntry').collection.updateMany(either(['grantedBy']), {
      $unset: { grantedBy: '' },
    });
    /** When they opened what a colleague shared with them, kept on the colleague's link, which stays. */
    await removed('openings', await deps.forgetOpenings(userId));
    const Links = modelOf('SharedLink').collection;
    const Guests = raw('tenantguests');
    /* Invitations they sent into a team stop with them. */
    await removed(
      'grants',
      await gone(modelOf('Token').collection, { type: 'tenant_team', 'metadata.by': userId }),
    );
    await removed('guests', await gone(Guests, { userId }));
    const theirGuests = await Guests.updateMany(
      { inviterId: userId },
      { $set: { inviterId: opaque, inviterEmail: '' } },
    );
    await removed('guests', theirGuests.modifiedCount ?? 0);
    /* A team they made stays, without their name on it; who else they asked in stays in it. */
    const Teams = modelOf('VeraTeam').collection;
    await Teams.updateMany({ createdBy: userId }, { $set: { createdBy: opaque } });
    await modelOf('VeraMembership').collection.updateMany(
      { invitedBy: userId },
      { $set: { invitedBy: opaque } },
    );
    await modelOf('VeraTeamGive').collection.updateMany(
      { givenBy: userId },
      { $set: { givenBy: opaque } },
    );
    results.grants = done(
      tally.grants + (tally.groups ?? 0) + (tally.guests ?? 0) + (tally.openings ?? 0),
    );

    results.usage = done(tally.usage);
    results.machines = done(tally.machines);
    results.channels = done(tally.channels);
    await removed('devices', await deps.forgetPushState(userId));
    results.devices = done(devices + (tally.devices ?? 0));
    await removed('audit', await deps.redactAudit({ userId, addresses, opaque }));
    results['head-audit'] = done(tally.audit ?? 0);

    /** Each store asked again: whatever is left, it did not say done. */
    const left = {
      'shared-projects':
        (await modelOf('ChatProject').collection.countDocuments({ user: userId })) +
        (await modelOf('VeraProjectVersion').collection.countDocuments({ user: userId })),
      account:
        (await countStore('account')) +
        (await theirSessions(userId, addresses)).length +
        (await theirBans(userId)).length +
        (await modelOf('User').collection.countDocuments({ _id: ids[1] })) +
        (await invitations.countDocuments({ ...ofPerson(), email: { $in: addresses } })) +
        (await mails.countDocuments({ ...ofPerson(), to: { $in: addresses } })),
      chats:
        (await countStore('chats')) +
        (await deps.files.count(userId, { tenantId, kept })) +
        (await deps.search.count(userId)),
      /** What others co-own stays, without their name. */
      creations:
        (await countStore('creations')) +
        (await modelOf('Agent').collection.countDocuments({
          /** `either` answers an `$or` of its own, so the two conditions are joined, not merged. */
          $and: [
            either(['author']),
            {
              $or: [
                { authorName: { $ne: opaque } },
                { 'support_contact.email': { $in: addresses } },
              ],
            },
          ],
        })),
      grants:
        (await countStore('grants')) +
        (await Group.countDocuments({ memberIds: userId })) +
        (await Links.countDocuments({ 'seenBy.user': userId })) +
        (await modelOf('ChatProject').collection.countDocuments({ 'seenBy.user': userId })) +
        (await modelOf('VeraProjectVersion').collection.countDocuments({ by: userId })) +
        (await modelOf('AclEntry').collection.countDocuments(either(['grantedBy']))) +
        (await Guests.countDocuments({ $or: [{ userId }, { inviterId: userId }] })) +
        (await modelOf('VeraTeam').collection.countDocuments({ createdBy: userId })) +
        (await modelOf('VeraMembership').collection.countDocuments({ invitedBy: userId })) +
        (await modelOf('VeraTeamGive').collection.countDocuments({ givenBy: userId })),
      usage: await countStore('usage'),
      machines: await countStore('machines'),
      channels: await countStore('channels'),
      'data-export': await deps.exports.count(userId),
      devices: await deps.forgetPushState(userId),
      'head-audit': await deps.redactAudit({ userId, addresses, opaque }),
    };
    for (const [store, count] of Object.entries(left)) {
      if (count > 0) {
        results[store] = { ...results[store], state: 'failed', detail: 'remaining' };
      }
    }
    /** Last of all: the addresses they had are what a run taken up again looks for them by. */
    if (Object.values(results).every((each) => each.state !== 'failed')) {
      const known = await records.forgetAddresses(userId);
      if (known > 0) {
        results.account.count = (results.account.count ?? 0) + known;
        if (results.account.state === 'nothing') {
          results.account.state = 'done';
        }
      }
    }
    return results;
  };
}

module.exports = { SWEEP, RAW_SWEEP, createHeadEraser };
