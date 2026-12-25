/**
 * TENANT-ONLY. Never goes upstream: see docs/multi-user.md ("Erasing a person").
 *
 * The head's part of erasing a person, run by `tenantErasure.js` once every service has erased its own: their shared projects pass to
 * the owner, the account cascade upstream has runs (`UserController.eraseAccount`), and a sweep by account id then takes what the
 * cascade does not walk, their files, their push devices and their name in the audit log. Every step is by account id and safe to run
 * again. The stores it answers for are those of `src/erasure/registry.mjs` with `by: "head"`, which also lists what each holds.
 */
const path = require('path');
const fs = require('fs/promises');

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
 * @param {{
 *   mongoose: typeof import('mongoose'),
 *   ownerAccountId: () => Promise<string | null>,
 *   eraseAccount: (userId: string) => Promise<boolean>,
 *   revokeConnectorTokens: (userId: string) => Promise<number>,
 *   forgetPushState: (userId: string) => number | Promise<number>,
 *   redactAudit: (person: { userId: string, email: string, opaque: string }) => Promise<number>,
 *   folders: { images: string, uploads: string },
 * }} deps `eraseAccount` runs the upstream cascade and answers whether there was an account; `revokeConnectorTokens` answers how many
 *   providers would not take a revocation
 */
function createHeadEraser(deps) {
  const { mongoose } = deps;

  const modelOf = (name) => {
    const model = mongoose.models[name];
    if (!model) {
      throw new Error(`no model ${name} to erase from`);
    }
    return model;
  };
  /** A raw collection the fork keeps with no model of its own, or whose model is registered only on first use. */
  const raw = (name) => mongoose.connection.collection(name);
  const gone = async (collection, filter) =>
    (await collection.deleteMany(filter)).deletedCount ?? 0;

  /** Their chat projects colleagues read pass to the owner, so the cascade, which deletes every project of theirs, leaves them. */
  async function passOnProjects(userId) {
    const ChatProject = modelOf('ChatProject');
    const AclEntry = modelOf('AclEntry');
    const owned = await ChatProject.collection
      .find({ user: userId }, { projection: { _id: 1 } })
      .toArray();
    const shared = await AclEntry.collection.distinct('resourceId', {
      resourceType: 'project',
      resourceId: { $in: owned.map((project) => project._id) },
    });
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

  async function removeFolders(userId) {
    const { images, uploads } = deps.folders;
    let count = 0;
    for (const folder of [
      path.join(images, userId),
      path.join(uploads, userId),
      path.join(uploads, 'temp', userId),
    ]) {
      const names = await fs.readdir(folder).catch((error) => {
        if (error.code === 'ENOENT') {
          return null;
        }
        throw error;
      });
      if (names !== null) {
        count += names.length;
        await fs.rm(folder, { recursive: true, force: true });
      }
    }
    return count;
  }

  return async function eraseHead({ userId, email, opaque }) {
    /** A malformed id would match nothing at best and every record with no owner at worst. */
    if (!ACCOUNT_ID.test(userId) || !email || !opaque) {
      throw new Error('erasure needs the account id, address and opaque id');
    }
    const ids = [userId, new mongoose.Types.ObjectId(userId)];
    const either = (fields) => ({ $or: fields.map((field) => ({ [field]: { $in: ids } })) });
    const countOf = async (specs) => {
      let count = 0;
      for (const [name, fields] of Object.entries(specs)) {
        count += await modelOf(name).collection.countDocuments(either(fields));
      }
      return count;
    };
    const sweep = async (specs) => {
      for (const [name, fields] of Object.entries(specs)) {
        await gone(modelOf(name).collection, either(fields));
      }
    };
    const made = async () => {
      let count = 0;
      for (const [name, field] of Object.entries(CREATIONS)) {
        count += await modelOf(name).collection.countDocuments(either([field]));
      }
      return count;
    };

    const results = {};
    const passedOn = await passOnProjects(userId);
    results['shared-projects'] = done(0, passedOn);
    const unrevoked = await deps.revokeConnectorTokens(userId);

    const before = {};
    for (const [store, specs] of Object.entries(SWEEP)) {
      before[store] = await countOf(specs);
    }
    const creations = await made();
    const hadAccount = await deps.eraseAccount(userId);
    for (const specs of Object.values(SWEEP)) {
      await sweep(specs);
    }

    const account =
      (await gone(raw('tenantinviteds'), { email })) +
      (await gone(raw('tenantaccessendeds'), { email })) +
      (await gone(raw('tenantaddresschanges'), { userId }));
    results.account = {
      ...done(before.account + account + (hadAccount ? 1 : 0)),
      ...(unrevoked > 0 ? { detail: 'not_revoked' } : {}),
    };

    const prompts = await gone(raw('quickprompts'), { user: userId });
    results.chats = done(before.chats + prompts + (await removeFolders(userId)));

    for (const name of NAMED_AUTHOR) {
      await modelOf(name).collection.updateMany(either(['author']), {
        $set: { authorName: opaque },
      });
    }
    const remaining = await made();
    results.creations = done(Math.max(0, creations - remaining), remaining);

    const Group = modelOf('Group').collection;
    const groups = await Group.updateMany({ memberIds: userId }, { $pull: { memberIds: userId } });
    await modelOf('AclEntry').collection.updateMany(either(['grantedBy']), {
      $unset: { grantedBy: '' },
    });
    const Guests = raw('tenantguests');
    const guest = await gone(Guests, { userId });
    const invited = await Guests.updateMany(
      { inviterId: userId },
      { $set: { inviterId: opaque, inviterEmail: '' } },
    );
    results.grants = done(
      before.grants + (groups.modifiedCount ?? 0) + guest + (invited.modifiedCount ?? 0),
    );

    results.usage = done(before.usage);
    results.machines = done(before.machines);
    results.channels = done(before.channels);
    results.devices = done(await deps.forgetPushState(userId));
    results['head-audit'] = done(await deps.redactAudit({ userId, email, opaque }));
    return results;
  };
}

module.exports = { SWEEP, createHeadEraser };
