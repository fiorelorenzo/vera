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
const { tenantCollection } = require('@librechat/data-schemas');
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
  grants: { AclEntry: ['principalId'], SystemGrant: ['principalId'] },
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
 *   decrypt: (value: string) => string,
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
   * Their chat projects that were ever shared pass to the owner, so the cascade, which deletes every project of theirs, leaves them.
   * @returns {Promise<number>}
   */
  async function passOnProjects(userId) {
    const ChatProject = modelOf('ChatProject');
    const AclEntry = modelOf('AclEntry');
    const owned = await ChatProject.collection
      .find({ user: userId }, { projection: { _id: 1 } })
      .toArray();
    if (owned.length === 0) {
      return 0;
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
    if (shared.length === 0) {
      return 0;
    }
    const heir = await deps.ownerAccountId();
    if (!heir || heir === userId) {
      throw new Error('there is no owner account to pass the shared projects to');
    }
    const kept = new Set(shared.map(String));
    const orphaned = owned.map((project) => String(project._id)).filter((id) => !kept.has(id));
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
    return shared.length;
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
    const agents = tenantCollection(Agent);
    await agents.updateMany(
      { 'support_contact.email': { $in: addresses } },
      { $unset: { support_contact: '' } },
    );
    await agents.updateMany(
      { 'versions.support_contact.email': { $in: addresses } },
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
    devices = 0,
    unrevoked,
    keepUnrevoked,
  }) {
    /** A malformed id would match nothing at best and every record with no owner at worst. */
    if (!ACCOUNT_ID.test(userId) || !email || !Array.isArray(addresses) || !opaque) {
      throw new Error('erasure needs the account id, address and opaque id');
    }
    const ids = [userId, new mongoose.Types.ObjectId(userId)];
    const either = (fields) => ({ $or: fields.map((field) => ({ [field]: { $in: ids } })) });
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
      let count = 0;
      for (const [name, field] of Object.entries(CREATIONS)) {
        count += await modelOf(name).collection.countDocuments(either([field]));
      }
      return count;
    };
    const user = await modelOf('User').collection.findOne(
      { _id: ids[1] },
      { projection: { tenantId: 1 } },
    );
    const tenantId = user?.tenantId;

    const results = {};
    results['shared-projects'] = done(0, await passOnProjects(userId));
    /** Before the cascade: while the rows are there, a failure here is found again. */
    const indexedCount = await deps.search.erase(userId);
    const revocations = await deps.revokeConnectorTokens(userId, {
      unrevoked,
      keep: keepUnrevoked,
    });
    const kept = await keptAvatars(either);

    const before = {};
    for (const store of Object.keys(SWEEP)) {
      before[store] = await countStore(store);
    }
    const creations = await made();
    const hadAccount = await deps.eraseAccount(userId);
    for (const store of Object.keys(SWEEP)) {
      await sweepStore(store);
    }

    const sessions = await theirSessions(userId, addresses);
    if (sessions.length > 0) {
      await gone(raw('verasessions'), { _id: { $in: sessions } });
    }
    const bans = await theirBans(userId);
    if (bans.length > 0) {
      await gone(raw('logs'), { _id: { $in: bans } });
    }
    const invitations = tenantCollection(raw('tenantinviteds'));
    const mails = tenantCollection(raw('tenantmailsends'));
    const invited = await gone(invitations, { email: { $in: addresses } });
    const mailed = await gone(mails, { to: { $in: addresses } });
    const pendingChange = await gone(raw('tenantaddresschanges'), { userId });
    const notRevoked = revocations.failed > 0 ? 'not_revoked' : undefined;
    const sharedGrant = revocations.shared > 0 ? 'shared_provider' : undefined;
    /** Access that stays at a provider is not "done": the record says why. */
    const stillGranted = notRevoked ?? sharedGrant;
    results.account = {
      ...done(
        before.account +
          sessions.length +
          bans.length +
          invited +
          mailed +
          pendingChange +
          (hadAccount ? 1 : 0),
      ),
      ...(stillGranted ? { state: 'kept', detail: stillGranted } : {}),
    };

    const fileCount = await deps.files.erase(userId, { tenantId, kept });
    results.chats = done(before.chats + fileCount + indexedCount);

    await scrubCreations({ userId, addresses, opaque }, either);
    const remaining = await made();
    results.creations = done(Math.max(0, creations - remaining), remaining);

    const Group = modelOf('Group').collection;
    const groups = await Group.updateMany({ memberIds: userId }, { $pull: { memberIds: userId } });
    await modelOf('AclEntry').collection.updateMany(either(['grantedBy']), {
      $unset: { grantedBy: '' },
    });
    const Guests = raw('tenantguests');
    const guest = await gone(Guests, { userId });
    const theirGuests = await Guests.updateMany(
      { inviterId: userId },
      { $set: { inviterId: opaque, inviterEmail: '' } },
    );
    results.grants = done(
      before.grants + (groups.modifiedCount ?? 0) + guest + (theirGuests.modifiedCount ?? 0),
    );

    results.usage = done(before.usage);
    results.machines = done(before.machines);
    results.channels = done(before.channels);
    results.devices = done(devices + (await deps.forgetPushState(userId)));
    results['head-audit'] = done(await deps.redactAudit({ userId, addresses, opaque }));

    /** Each store asked again: whatever is left, it did not say done. */
    const left = {
      'shared-projects': await modelOf('ChatProject').collection.countDocuments({ user: userId }),
      account:
        (await countStore('account')) +
        (await theirSessions(userId, addresses)).length +
        (await theirBans(userId)).length +
        (await modelOf('User').collection.countDocuments({ _id: ids[1] })) +
        (await invitations.countDocuments({ email: { $in: addresses } })) +
        (await mails.countDocuments({ to: { $in: addresses } })),
      chats:
        (await countStore('chats')) +
        (await deps.files.count(userId, { tenantId, kept })) +
        (await deps.search.count(userId)),
      /** What others co-own stays, without their name. */
      creations: await modelOf('Agent').collection.countDocuments({
        /** `either` answers an `$or` of its own, so the two conditions are joined, not merged. */
        $and: [
          either(['author']),
          {
            $or: [{ authorName: { $ne: opaque } }, { 'support_contact.email': { $in: addresses } }],
          },
        ],
      }),
      grants:
        (await countStore('grants')) +
        (await Group.countDocuments({ memberIds: userId })) +
        (await modelOf('AclEntry').collection.countDocuments(either(['grantedBy']))) +
        (await Guests.countDocuments({ $or: [{ userId }, { inviterId: userId }] })),
      usage: await countStore('usage'),
      machines: await countStore('machines'),
      channels: await countStore('channels'),
      devices: await deps.forgetPushState(userId),
      'head-audit': await deps.redactAudit({ userId, addresses, opaque }),
    };
    for (const [store, count] of Object.entries(left)) {
      if (count > 0) {
        results[store] = { state: 'failed', detail: 'remaining', count: results[store].count };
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
