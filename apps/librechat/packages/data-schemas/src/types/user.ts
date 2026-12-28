import type {
  TUserFavorite,
  RefillIntervalUnit,
  BalanceRefillMode,
  StatefulCodeEnvironment,
} from 'librechat-data-provider';
import type { Document, Types } from 'mongoose';

/** TENANT-ONLY: a person's own version of the first agent. */
export interface IUserVera {
  look?: { character?: string; color?: string; accessory?: string; glasses?: boolean };
  answer?: { length?: string; tone?: string; address?: string };
  off?: string[];
}

/** TENANT-ONLY: see `schema/user.ts`, `agentImport`. */
export interface IUserAgentImport {
  done?: boolean;
  came?: { agent: string; name: string; lost: string[] }[];
  shared?: { agent: string; name: string; by?: string }[];
  left?: string[];
}

export interface IUser extends Document {
  _id: Types.ObjectId;
  /**
   * Mongoose's `Document.id` virtual is typed `id?: any`. At runtime it's
   * always `_id.toString()` for a hydrated doc, so narrow to a required
   * string. This also lets `IUser` satisfy Express.User augmentations
   * (the OIDC remote-agent middleware assigns `req.user = IUser` where
   * the project's local `Express.User` requires `id: string`).
   */
  id: string;
  name?: string;
  username?: string;
  email: string;
  emailVerified: boolean;
  emailChangedAt?: Date;
  password?: string;
  avatar?: string;
  provider: string;
  role?: string;
  /** TENANT-ONLY: the person's other head roles, and the `role` they count beside (`tenant/rolesHeld.ts`). */
  extraRoles?: string[];
  extraRolesFor?: string;
  googleId?: string;
  facebookId?: string;
  openidId?: string;
  samlId?: string;
  ldapId?: string;
  githubId?: string;
  discordId?: string;
  appleId?: string;
  plugins?: string[];
  openidIssuer?: string;
  twoFactorEnabled?: boolean;
  /**
   * When required enrollment promoted this account. Access tokens are stateless, so this is the
   * cutoff that retires the ones minted while the account still had no second factor.
   */
  twoFactorEnrolledAt?: Date | null;
  totpSecret?: string;
  backupCodes?: Array<{
    codeHash: string;
    used: boolean;
    usedAt?: Date | null;
  }>;
  pendingTotpSecret?: string;
  pendingBackupCodes?: Array<{
    codeHash: string;
    used: boolean;
    usedAt?: Date | null;
  }>;
  /** Instant of the last credential change; bearer tokens issued before it are rejected */
  credentialsChangedAt?: Date | null;
  /** TENANT-ONLY. When an administrator ended the person's access; every sign-in and bearer is refused while it is set. */
  accessEndedAt?: Date | null;
  /** TENANT-ONLY. The id of the administrator who ended the access. */
  accessEndedBy?: string | null;
  /** TENANT-ONLY. When a guest from outside the installation stops working; every sign-in and bearer is refused from then on. */
  guestExpiresAt?: Date | null;
  /** TENANT-ONLY. The providers the person has a key of their own for; not selected unless asked (`schema/user.ts`). */
  ownKeyProviders?: string[];
  /** TENANT-ONLY. Not stored: the providers whose own key answered in the request this object was loaded for (`ownKeyRecordOf`). */
  ownKeyAnswered?: string[];
  /** SHA-256 hash of the one-time nonce that authorizes the backup-code acknowledgement step. */
  twoFactorAcknowledgementNonceHash?: string | null;
  /** SHA-256 hash of the one-time nonce that authorizes required-enrollment finalization. */
  twoFactorFinalizationNonceHash?: string | null;
  refreshToken?: Array<{
    refreshToken: string;
  }>;
  expiresAt?: Date;
  termsAccepted?: boolean;
  termsAcceptedAt?: Date | null;
  /** Present only when termsAcceptedAt was backfilled by config/migrate-terms-timestamp.js. */
  termsAcceptedSource?: 'migration';
  /** Internal fence that prevents agent-trigger admission during account deletion. */
  agentTriggerDeletionStartedAt?: Date;
  /** Durable identity shared by every offline recovery of this erasure attempt. */
  agentTriggerDeletionAttemptId?: string;
  /** Expiring fences closing subagent admission while bulk deletions drain. */
  subagentAdmissionFences?: Array<{
    token: string;
    expiresAt: Date;
  }>;
  personalization?: {
    memories?: boolean;
    statefulCodeEnvironment?: StatefulCodeEnvironment;
    /** TENANT-ONLY: the sites whose pictures a card shows this person without a press. */
    pictureSites?: string[];
    /** TENANT-ONLY: the time zone of the person's browser at their last message, for the start of their day. */
    timezone?: string;
    /** TENANT-ONLY: the language of the page at the person's last message, for what is written for them. */
    language?: 'en' | 'it';
    /** TENANT-ONLY: the person's own switch for Vera's rounds; on unless they turned it off. */
    initiative?: boolean;
    initiativePush?: boolean;
    /** TENANT-ONLY: this person's own version of the first agent; absent parts are the installation's. */
    vera?: IUserVera;
    /** TENANT-ONLY: the screen of the first minutes a new account is at; absent once finished or left, and on older accounts. */
    firstMinutes?: string;
  };
  favorites?: TUserFavorite[];
  /** Display order for the sidebar's Pinned section: favorite and pinned-chat
   *  entry keys interleaved (`agent:`, `spec:`, `model:`, `convo:` prefixes). */
  pinnedOrder?: string[];
  /** TENANT-ONLY: what the import of their agents of the old builder has to tell them (`schema/user.ts`). */
  agentImport?: IUserAgentImport;
  /** Per-skill active/inactive overrides. Key = skillId, value = active state. */
  skillStates?: Record<string, boolean>;
  createdAt?: Date;
  updatedAt?: Date;
  /** Field for external source identification (for consistency with TPrincipal schema) */
  idOnTheSource?: string;
  tenantId?: string;
  /** Derived search tokens (see `~/utils/search`); `select: false`. */
  nameTokens?: string[];
  emailTokens?: string[];
  usernameTokens?: string[];
  federatedTokens?: OIDCTokens;
  openidTokens?: OIDCTokens;
}

/**
 * Predicates that bind a required two-factor enrollment mutation to the exact state its
 * caller observed. Every supplied field is ANDed into the compare-and-swap filter, so a
 * concurrent regeneration, acknowledgement, or finalization loses the race and fails closed.
 */
export interface TwoFactorEnrollmentGuard {
  pendingTotpSecret?: string;
  pendingBackupCodes?: NonNullable<IUser['pendingBackupCodes']>;
  twoFactorAcknowledgementNonceHash?: string;
  twoFactorFinalizationNonceHash?: string;
}

/** Fields a required two-factor enrollment step may write; `null` clears the stored value. */
export interface TwoFactorEnrollmentUpdate {
  totpSecret?: string | null;
  backupCodes?: NonNullable<IUser['backupCodes']>;
  twoFactorEnabled?: boolean;
  twoFactorEnrolledAt?: Date;
  pendingTotpSecret?: string | null;
  pendingBackupCodes?: NonNullable<IUser['pendingBackupCodes']>;
  twoFactorAcknowledgementNonceHash?: string | null;
  twoFactorFinalizationNonceHash?: string | null;
}

export interface OIDCTokens {
  access_token?: string;
  id_token?: string;
  refresh_token?: string;
  expires_at?: number;
}

export interface BalanceConfig {
  enabled?: boolean;
  startBalance?: number;
  autoRefillEnabled?: boolean;
  refillIntervalValue?: number;
  refillIntervalUnit?: RefillIntervalUnit;
  refillAmount?: number;
  refillMode?: BalanceRefillMode;
  reservationTtlMs?: number;
}

export interface CreateUserRequest extends Partial<IUser> {
  email: string;
}

/** A user's own fields, without Mongoose document members. */
type UserFields = Omit<IUser, keyof Document>;

/**
 * A stored user as plain data with a storage-neutral id: what `.lean()` queries and `.toObject()`
 * return. New contracts take and return this rather than the `IUser` document type.
 */
export type UserRecord = UserFields & { _id: { toString(): string } };

/** The fields a new user is created with, as plain data. */
export type NewUserData = Partial<UserFields> & { email: string };

/** The created user, or `user_exists` when an account already holds its email or provider identity. */
export type CreateUserIfAbsentResult =
  | { ok: true; value: UserRecord }
  | { ok: false; error: { code: 'user_exists' } };

export interface UserDeleteResult {
  deletedCount: number;
  message: string;
}
