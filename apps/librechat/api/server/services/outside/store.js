/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md.
 *
 * What the sign-in for apps keeps in the head's Mongo, so that it survives an update and both heads of an update see the same:
 *
 *   - `TenantOutsideState`: the authorization server's own records (authorization codes, tokens, grants, requests waiting for an
 *     answer). The value an app holds is the record's id, so only its SHA-256 is stored; what a record holds is JSON text. A record
 *     expires by itself.
 *   - `TenantOutsideKeys`: the signing and cookie keys, made once, sealed with the head's own encryption key (`CREDS_KEY`).
 *
 * The authorization server keeps **no session of its own**: a `Session` record is never written and never found, so every request of
 * an app is answered by the head's sign-in of that moment, and signing out or losing the account leaves nothing that skips it.
 */
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { tenantSchema } = require('../tenantScope');
const { encryptV3, decryptV3, installationWork } = require('@librechat/data-schemas');

const KEYS_ID = 'keys';

function model(name, definition, indexes = [], schemaOf = tenantSchema) {
  if (mongoose.models[name]) {
    return mongoose.models[name];
  }
  const schema = schemaOf(definition, { versionKey: false });
  for (const [fields, options] of indexes) {
    schema.index(fields, options);
  }
  return mongoose.model(name, schema);
}

const stateModel = () =>
  model(
    'TenantOutsideState',
    {
      _id: { type: String },
      grantId: { type: String, default: null },
      /** Whose it is, when it is somebody's: what erasing a person removes by. */
      accountId: { type: String, default: null },
      payload: { type: String, required: true },
      consumedAt: { type: Date, default: null },
      expiresAt: { type: Date, default: null },
    },
    [
      [{ grantId: 1 }, {}],
      [{ accountId: 1 }, {}],
      [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
    ],
  );

/** The installation's, not a tenant's: one set of keys signs for the whole head. */
const keysModel = () =>
  model(
    'TenantOutsideKeys',
    { _id: { type: String }, sealed: { type: String, required: true } },
    [],
    (definition, options) => new mongoose.Schema(definition, options),
  );

const keyOf = (name, id) => `${name}:${crypto.createHash('sha256').update(id).digest('base64url')}`;

/** Drops every record of a grant, the grant itself included: nothing issued under it is found again. */
async function destroyGrant(grantId) {
  await installationWork('grant-change', () =>
    stateModel().deleteMany({ $or: [{ grantId }, { _id: keyOf('Grant', grantId) }] }),
  );
}

/** The stored names of the tokens of a grant: what an app that was closed may still present. */
async function tokenKeys(grantId) {
  const records = await installationWork('grant-change', () =>
    stateModel()
      .find({ grantId, _id: { $regex: '^(AccessToken|RefreshToken):' } }, '_id')
      .lean(),
  );
  return records.map(({ _id }) => _id);
}

/** Drops what was issued and matches `filter` (`{}` for all of it). */
async function forgetIssued(filter) {
  await installationWork('grant-change', () => stateModel().deleteMany(filter));
}

/** Spends a record once: true for the one caller that did, false for every other, two arriving together included. */
async function claim(name, id) {
  const spent = await installationWork('sign-in', () =>
    stateModel().updateOne(
      { _id: keyOf(name, id), consumedAt: null },
      { $set: { consumedAt: new Date() } },
    ),
  );
  return spent.modifiedCount === 1;
}

/**
 * The adapter `oidc-provider` stores through, one instance per kind of record (`name`).
 *
 * `onReuse(grantId)` is called when a code or a refresh token that was already spent is spent again by a request that got past the
 * library's own check, which two requests arriving together do: spending is one conditional write, so exactly one of them wins.
 */
function createAdapter({ onReuse, InvalidGrant }) {
  return class OutsideAdapter {
    constructor(name) {
      this.name = name;
    }

    async upsert(id, payload, expiresIn) {
      if (this.name === 'Session') {
        return;
      }
      const { jti: _secret, ...rest } = payload;
      /* TENANT-ONLY: an app signing in; who it is for is in the record, not in a session. */
      await installationWork('sign-in', () =>
        stateModel().updateOne(
          { _id: keyOf(this.name, id) },
          {
            $set: {
              payload: JSON.stringify(rest),
              grantId: payload.grantId ?? null,
              accountId:
                payload.accountId ??
                payload.result?.login?.accountId ??
                payload.session?.accountId ??
                null,
              expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : null,
            },
          },
          { upsert: true },
        ),
      );
    }

    async find(id) {
      if (this.name === 'Session') {
        return undefined;
      }
      const stored = await installationWork('sign-in', () =>
        stateModel().findById(keyOf(this.name, id)).lean(),
      );
      if (!stored || (stored.expiresAt != null && stored.expiresAt.getTime() <= Date.now())) {
        return undefined;
      }
      const payload = { ...JSON.parse(stored.payload), jti: id };
      if (stored.consumedAt != null) {
        payload.consumed = Math.floor(stored.consumedAt.getTime() / 1000);
      }
      return payload;
    }

    async findByUid() {
      return undefined;
    }

    async findByUserCode() {
      return undefined;
    }

    async consume(id) {
      if (await claim(this.name, id)) {
        return;
      }
      const stored = await installationWork('sign-in', () =>
        stateModel().findById(keyOf(this.name, id), 'grantId').lean(),
      );
      if (stored?.grantId) {
        await onReuse(stored.grantId);
      }
      throw new InvalidGrant('already used');
    }

    async destroy(id) {
      await installationWork('sign-in', () =>
        stateModel().deleteOne({ _id: keyOf(this.name, id) }),
      );
    }

    async revokeByGrantId(grantId) {
      await installationWork('grant-change', () =>
        stateModel().deleteMany({ grantId, _id: { $regex: `^${this.name}:` } }),
      );
    }
  };
}

function newKeys() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    jwks: {
      keys: [
        {
          ...privateKey.export({ format: 'jwk' }),
          use: 'sig',
          alg: 'RS256',
          kid: crypto.randomUUID(),
        },
      ],
    },
    cookieKeys: [crypto.randomBytes(32).toString('base64url')],
  };
}

/**
 * The installation's signing keys and cookie keys, made at the first use and the same from then on, for every head that shares the
 * database: two that start together both read back the one that was written first.
 * @returns {Promise<{ jwks: { keys: object[] }, cookieKeys: string[] }>}
 */
async function loadKeys() {
  const Keys = keysModel();
  let stored = await Keys.findById(KEYS_ID).lean();
  if (!stored) {
    try {
      stored = await Keys.findOneAndUpdate(
        { _id: KEYS_ID },
        { $setOnInsert: { sealed: encryptV3(JSON.stringify(newKeys())) } },
        { upsert: true, new: true },
      ).lean();
    } catch (error) {
      if (error?.code !== 11000) {
        throw error;
      }
      stored = await Keys.findById(KEYS_ID).lean();
    }
  }
  return JSON.parse(decryptV3(stored.sealed));
}

module.exports = { createAdapter, claim, destroyGrant, forgetIssued, loadKeys, keyOf, tokenKeys };
