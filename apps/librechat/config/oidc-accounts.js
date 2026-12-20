/**
 * The accounts an installation with company sign-in (OpenID) needs that the sign-in itself cannot make, run by `veractl` inside the head's container
 * (`src/install/oidc-accounts.mjs`):
 *
 *   sync-account <email> <name> <username>   reads the password from stdin (its first line, never an argument). Makes the account the installation's syncs sign in
 *                                            with, or brings an existing one to the same state: a local account with that password, an ADMIN, email verified. A password
 *                                            that replaces another retires what the old one made, as `reset-password.js` does (sessions, passkeys, the cutoff that
 *                                            rejects earlier access tokens, the cached document). It is made here, not by `create-user`, which refuses an address
 *                                            outside `registration.allowedDomains`: the account belongs to no company mailbox and is on no allowed domain.
 *   link-password-accounts [--keep=<email>] [--adopt=<agent id>,...] [--dry-run]
 *                                            for an installation that changes from email sign-in to company sign-in: every local account but the kept ones becomes
 *                                            an OpenID account (`provider: openid`, no password), and its sessions, passkeys and cached document are retired.
 *                                            `findOpenIDUser` then finds it by its email at the person's first sign-in and links it to the provider's subject, keeping
 *                                            the account and its data; as a local account it was refused (`packages/api/src/auth/openid.ts`). `--adopt` hands the named
 *                                            agents (the voices) that one of the converted accounts wrote to the first kept account (a dry run lists them): a voice is edited only by its author (`tenantVoiceReadOnly`), and the author
 *                                            was an account that can no longer sign in.
 *   inspect-account <email>                  prints what the head holds for the address: its id, provider and whether the provider has claimed it (an `openidId`).
 *
 * Prints one line, `VERA_RESULT <json>`, and exits non-zero with the reason on stderr when it cannot do what it was asked.
 */
const path = require('path');
const mongoose = require('mongoose');
const {
  hashSecret,
  createPasswordResetUpdate,
  restampRetirementCutoff,
} = require('@librechat/api');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { User, Session, Passkey, Agent } = createModels(mongoose);
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const getLogStores = require('~/cache/getLogStores');
const connect = require('./connect');

const RESULT_PREFIX = 'VERA_RESULT ';
const MIN_PASSWORD_LENGTH = 12;

const normalize = (email) =>
  String(email ?? '')
    .trim()
    .toLowerCase();

/**
 * Retires what an account's earlier credentials made, in the order `reset-password.js` does: passkeys and refresh sessions first (they could mint tokens after the
 * stamp), then the cutoff re-dated, then the cached document evicted. The credential is already changed, so every step runs and the first failure is raised.
 *
 * @param {{ Session: any, Passkey: any, methods: any }} deps
 * @param {string} userId
 * @param {Date} stampedAt the `credentialsChangedAt` the credential write carried
 */
async function retireCredentials({ Session, Passkey, methods }, userId, stampedAt) {
  let failure;
  for (const step of [
    () => Passkey.deleteMany({ user: userId }),
    () => Session.deleteMany({ user: userId }),
    () =>
      restampRetirementCutoff('credentialsChangedAt', userId, stampedAt, (cutoff, expectedState) =>
        methods.updateUser(userId, cutoff, expectedState, { preserveExpiresAt: true }),
      ),
    () => methods.awaitAuthUserDocEviction(userId),
  ]) {
    try {
      await step();
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure) {
    throw failure;
  }
}

/**
 * @param {{ User: any, Session: any, Passkey: any, methods: any }} deps
 * @param {{ email: string, name: string, username: string, password: string }} account
 */
async function ensureSyncAccount(deps, { email, name, username, password }) {
  const { User, methods } = deps;
  if (!email.includes('@')) {
    throw new Error(`"${email}" is not an email address`);
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`the password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  const hashed = await hashSecret(password);
  const existing = await User.findOne({ email });
  if (existing && existing.provider !== 'local') {
    throw new Error(
      `${email} is an account of the ${existing.provider} provider, not a local one: it cannot be the sync account`,
    );
  }
  if (existing) {
    const id = existing._id.toString();
    const reset = createPasswordResetUpdate(hashed);
    const updated = await methods.updateUser(
      id,
      { ...reset, role: 'ADMIN', emailVerified: true },
      {},
      { preserveExpiresAt: true },
    );
    if (!updated) {
      throw new Error(`${email} vanished during the update`);
    }
    await retireCredentials(deps, id, reset.credentialsChangedAt);
    return { created: false, id };
  }
  const created = await methods.createUser(
    {
      provider: 'local',
      email,
      username,
      name,
      avatar: null,
      role: 'ADMIN',
      password: hashed,
      emailVerified: true,
    },
    undefined,
    true,
    true,
  );
  return { created: true, id: String(created._id) };
}

/**
 * Hands the agents `agentIds` to `to` (a user id): their author, and the owner permission on them, so the sync account is the one account that may edit a voice. Only an agent
 * whose author is one of `from` (the accounts being converted, which stop signing in) moves: an id that names an agent someone else wrote is left with them. With `dryRun` it
 * reports what it would move and writes nothing.
 *
 * @param {{ Agent: any, grantOwner: (agent: any, userId: string) => Promise<unknown> }} deps
 * @param {string[]} agentIds
 * @param {unknown} to
 * @param {Set<string>} from user ids
 * @param {boolean} dryRun
 */
async function adoptAgents({ Agent, grantOwner }, agentIds, to, from, dryRun) {
  const agents = await Agent.find({ id: { $in: agentIds } }, '_id id author').lean();
  const adopted = [];
  for (const agent of agents) {
    if (String(agent.author) === String(to) || !from.has(String(agent.author))) {
      continue;
    }
    if (!dryRun) {
      await Agent.updateOne({ _id: agent._id }, { $set: { author: to } });
      await grantOwner(agent, String(to));
    }
    adopted.push(agent.id);
  }
  return adopted;
}

/**
 * @param {{ User: any, Session: any, Passkey: any, Agent: any, methods: any, grantOwner: Function }} deps
 * @param {{ keep: string[], adopt: string[], dryRun: boolean }} options
 */
async function linkPasswordAccounts(deps, { keep, adopt, dryRun }) {
  const { User } = deps;
  const kept = keep.map(normalize);
  const users = await User.find({ provider: 'local', email: { $nin: kept } }, '_id email').lean();
  let adopted = [];
  if (adopt.length > 0) {
    const owner = kept.length > 0 ? await User.findOne({ email: kept[0] }, '_id').lean() : null;
    if (!owner) {
      throw new Error('--adopt needs the sync account (--keep=<email>) to exist');
    }
    adopted = await adoptAgents(
      deps,
      adopt,
      owner._id,
      new Set(users.map((user) => String(user._id))),
      dryRun,
    );
  }
  if (!dryRun) {
    const stampedAt = new Date();
    for (const user of users) {
      const id = String(user._id);
      await User.updateOne(
        { _id: user._id },
        { $set: { provider: 'openid', credentialsChangedAt: stampedAt }, $unset: { password: 1 } },
      );
      await retireCredentials(deps, id, stampedAt);
    }
  }
  return { linked: users.map((user) => user.email), adopted, dryRun };
}

/** @param {{ User: any }} deps */
async function inspectAccount({ User }, email) {
  const user = await User.findOne({ email: normalize(email) }, '_id provider openidId role').lean();
  if (!user) {
    return { found: false };
  }
  return {
    found: true,
    id: String(user._id),
    provider: user.provider ?? 'local',
    claimed: Boolean(user.openidId),
    role: user.role,
  };
}

async function readFirstLine(stream) {
  let text = '';
  for await (const chunk of stream) {
    text += chunk;
    if (text.includes('\n')) {
      break;
    }
  }
  return text.split('\n')[0].replace(/\r$/, '');
}

/**
 * @param {string[]} argv the arguments after the script name
 * @param {object} deps `User`, `Session`, `Passkey`, `Agent`, `methods`, `grantOwner` and `readPassword`
 */
async function run(argv, deps) {
  const [command, ...rest] = argv;
  if (command === 'sync-account') {
    const [email, name, username] = rest;
    if (!email || !name || !username) {
      throw new Error('usage: sync-account <email> <name> <username> (the password on stdin)');
    }
    return {
      command,
      ...(await ensureSyncAccount(deps, {
        email: normalize(email),
        name,
        username,
        password: await deps.readPassword(),
      })),
    };
  }
  if (command === 'link-password-accounts') {
    const flag = (name) =>
      rest.filter((arg) => arg.startsWith(`--${name}=`)).map((arg) => arg.slice(name.length + 3));
    return {
      command,
      ...(await linkPasswordAccounts(deps, {
        keep: flag('keep'),
        adopt: flag('adopt').flatMap((list) => list.split(',').filter(Boolean)),
        dryRun: rest.includes('--dry-run'),
      })),
    };
  }
  if (command === 'inspect-account' && rest[0]) {
    return { command, ...(await inspectAccount(deps, rest[0])) };
  }
  throw new Error(
    'usage: oidc-accounts.js sync-account <email> <name> <username> | link-password-accounts [--keep=<email>] [--adopt=<id>,...] [--dry-run] | inspect-account <email>',
  );
}

module.exports = {
  ensureSyncAccount,
  linkPasswordAccounts,
  adoptAgents,
  inspectAccount,
  run,
  RESULT_PREFIX,
};

if (require.main === module) {
  (async () => {
    try {
      await connect();
      const methods = createMethods(mongoose, { getCache: getLogStores });
      /** The owner permissions `createAgent` grants the author of an agent. */
      const grantOwner = async (agent, userId) => {
        const { grantPermission } = require('~/server/services/PermissionService');
        const { PrincipalType, ResourceType, AccessRoleIds } = require('librechat-data-provider');
        for (const [resourceType, accessRoleId] of [
          [ResourceType.AGENT, AccessRoleIds.AGENT_OWNER],
          [ResourceType.REMOTE_AGENT, AccessRoleIds.REMOTE_AGENT_OWNER],
        ]) {
          await grantPermission({
            principalType: PrincipalType.USER,
            principalId: userId,
            resourceType,
            resourceId: agent._id,
            accessRoleId,
            grantedBy: userId,
          });
        }
      };
      const result = await run(process.argv.slice(2), {
        User,
        Session,
        Passkey,
        Agent,
        methods,
        grantOwner,
        readPassword: () => readFirstLine(process.stdin),
      });
      process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(result)}\n`);
      process.exit(0);
    } catch (err) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(1);
    }
  })();
}
