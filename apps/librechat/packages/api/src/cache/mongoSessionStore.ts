/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The sessions of company sign-in kept in the database the head already has, for an installation with no Redis: an in-memory store
 * signs everyone out at every restart. A session can hold the provider's refresh token, so it is written encrypted; Mongo removes
 * an expired one by its TTL index, and a read never answers one.
 */
import mongoose from 'mongoose';
import session from 'express-session';
import { decryptV3, encryptV3 } from '@librechat/data-schemas';

interface StoredSession {
  _id: string;
  data: string;
  expiresAt: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const sessionModel = (): mongoose.Model<StoredSession> =>
  (mongoose.models.VeraSession as mongoose.Model<StoredSession>) ??
  mongoose.model<StoredSession>(
    'VeraSession',
    new mongoose.Schema<StoredSession>(
      {
        _id: { type: String },
        data: { type: String, required: true },
        expiresAt: { type: Date, required: true, expires: 0 },
      },
      { versionKey: false },
    ),
  );

/** A session written under another key (a restore, a rotated `CREDS_KEY`) is no session: the person signs in again. */
const open = (data: string): session.SessionData | null => {
  try {
    return JSON.parse(decryptV3(data));
  } catch {
    return null;
  }
};

export class MongoSessionStore extends session.Store {
  constructor(
    private readonly prefix: string,
    private readonly ttl: number = DAY_MS,
  ) {
    super();
  }

  private expiry(data: session.SessionData): Date {
    const { expires } = data.cookie;
    return expires != null ? new Date(expires) : new Date(Date.now() + this.ttl);
  }

  get(sid: string, callback: (error: unknown, data?: session.SessionData | null) => void): void {
    sessionModel()
      .findOne({ _id: this.prefix + sid, expiresAt: { $gt: new Date() } })
      .lean<StoredSession>()
      .then((found) => (found ? open(found.data) : null))
      .then(
        (data) => callback(null, data),
        (error) => callback(error),
      );
  }

  set(sid: string, data: session.SessionData, callback?: (error?: unknown) => void): void {
    sessionModel()
      .updateOne(
        { _id: this.prefix + sid },
        { data: encryptV3(JSON.stringify(data)), expiresAt: this.expiry(data) },
        { upsert: true },
      )
      .then(
        () => callback?.(),
        (error) => callback?.(error),
      );
  }

  touch(sid: string, data: session.SessionData, callback?: () => void): void {
    sessionModel()
      .updateOne({ _id: this.prefix + sid }, { expiresAt: this.expiry(data) })
      .then(
        () => callback?.(),
        () => callback?.(),
      );
  }

  destroy(sid: string, callback?: (error?: unknown) => void): void {
    sessionModel()
      .deleteOne({ _id: this.prefix + sid })
      .then(
        () => callback?.(),
        (error) => callback?.(error),
      );
  }
}
