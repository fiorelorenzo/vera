import { Schema } from 'mongoose';
import { SystemRoles, STATEFUL_CODE_ENVIRONMENTS } from 'librechat-data-provider';
import { applySearchTokens } from '~/models/plugins/searchTokens';
import { isReservedTenantId } from '~/config/tenantContext';
import { guardExtraRoles } from '~/tenant/rolesHeld';
import { USER_SEARCH_TOKEN_FIELDS } from '~/utils/search';
import { IUser } from '~/types';

// Session sub-schema
const SessionSchema = new Schema(
  {
    refreshToken: {
      type: String,
      default: '',
    },
  },
  { _id: false },
);

/**
 * TENANT-ONLY: a person's own version of the first agent (`docs/develop/head/new-chat.md`, "Each person's Vera"). Every part is
 * optional and absent means the installation's; the head checks the values against the ids it knows before it writes them
 * (`api/server/services/tenantVera.js`).
 */
const VeraSchema = new Schema(
  {
    look: {
      type: new Schema(
        { character: String, color: String, accessory: String, glasses: Boolean },
        { _id: false },
      ),
      default: undefined,
    },
    answer: {
      type: new Schema({ length: String, tone: String, address: String }, { _id: false }),
      default: undefined,
    },
    /** Names of servers the person does not want her to use. */
    off: { type: [String], default: undefined },
  },
  { _id: false },
);

// Backup code sub-schema
const BackupCodeSchema = new Schema(
  {
    codeHash: { type: String, required: true },
    used: { type: Boolean, default: false },
    usedAt: { type: Date, default: null },
  },
  { _id: false },
);

const userSchema: Schema<IUser> = new Schema<IUser>(
  {
    name: {
      type: String,
    },
    username: {
      type: String,
      lowercase: true,
      default: '',
    },
    email: {
      type: String,
      required: [true, "can't be blank"],
      lowercase: true,
      match: [/\S+@\S+\.\S+/, 'is invalid'],
      index: true,
    },
    emailVerified: {
      type: Boolean,
      required: true,
      default: false,
    },
    /** Set when a confirmed email change commits; password resets use it to refuse
     * address-less legacy tokens that a mixed-version deployment could still mint. */
    emailChangedAt: {
      type: Date,
    },
    password: {
      type: String,
      trim: true,
      minlength: 8,
      maxlength: 128,
      select: false,
    },
    avatar: {
      type: String,
      required: false,
    },
    provider: {
      type: String,
      required: true,
      default: 'local',
    },
    role: {
      type: String,
      default: SystemRoles.USER,
    },
    /* TENANT-ONLY: the person's other head roles, and the `role` they were written beside (tenant/rolesHeld.ts). */
    extraRoles: { type: [String], default: undefined },
    extraRolesFor: { type: String },
    googleId: {
      type: String,
    },
    facebookId: {
      type: String,
    },
    openidId: {
      type: String,
    },
    openidIssuer: {
      type: String,
    },
    samlId: {
      type: String,
    },
    ldapId: {
      type: String,
    },
    githubId: {
      type: String,
    },
    discordId: {
      type: String,
    },
    appleId: {
      type: String,
    },
    plugins: {
      type: Array,
    },
    twoFactorEnabled: {
      type: Boolean,
      default: false,
    },
    twoFactorEnrolledAt: {
      type: Date,
      default: null,
    },
    totpSecret: {
      type: String,
      select: false,
    },
    backupCodes: {
      type: [BackupCodeSchema],
      select: false,
    },
    pendingTotpSecret: {
      type: String,
      select: false,
    },
    pendingBackupCodes: {
      type: [BackupCodeSchema],
      select: false,
      default: undefined,
    },
    /**
     * Instant of the last credential change (password reset). Access tokens issued
     * before it are rejected at JWT verification, so a token that outlives the reset
     * cannot keep authenticating.
     */
    credentialsChangedAt: {
      type: Date,
    },
    /**
     * TENANT-ONLY. Set when an administrator ended the person's access (`docs/administer/multi-user.md`, "Ending a person's
     * access"): every sign-in kind and every bearer is refused while it is set, and adding the person again clears it.
     */
    accessEndedAt: {
      type: Date,
      default: null,
    },
    /** TENANT-ONLY. The id of the administrator who ended the access. */
    accessEndedBy: {
      type: String,
      default: null,
    },
    /**
     * TENANT-ONLY. The instant a guest from outside the installation stops working (`docs/administer/multi-user.md`, "Guests"): every sign-in kind and every
     * bearer is refused from then on, as if the access had been ended, and a sweep ends the sessions and the grants. Null for everyone else.
     */
    guestExpiresAt: {
      type: Date,
      default: null,
    },
    /**
     * TENANT-ONLY. The providers this person added a key of their own for, noted by the head as it forwards the addition and the removal
     * (`packages/api/src/utils/ownKey.ts`). Only a person listed here is asked about at the Settings service. Never selected unless asked.
     */
    ownKeyProviders: {
      type: [String],
      default: undefined,
      select: false,
    },
    twoFactorAcknowledgementNonceHash: {
      type: String,
      select: false,
      default: null,
    },
    twoFactorFinalizationNonceHash: {
      type: String,
      select: false,
      default: null,
    },
    refreshToken: {
      type: [SessionSchema],
    },
    expiresAt: {
      type: Date,
      expires: 604800, // 7 days in seconds
    },
    termsAccepted: {
      type: Boolean,
      default: false,
    },
    termsAcceptedAt: {
      type: Date,
      default: null,
    },
    /** Set only when termsAcceptedAt was backfilled rather than recorded at acceptance. */
    termsAcceptedSource: {
      type: String,
      enum: ['migration'],
    },
    agentTriggerDeletionStartedAt: {
      type: Date,
      select: false,
    },
    agentTriggerDeletionAttemptId: {
      type: String,
      select: false,
    },
    subagentAdmissionFences: {
      type: [
        {
          token: { type: String, required: true },
          expiresAt: { type: Date, required: true },
        },
      ],
      _id: false,
      select: false,
      default: undefined,
    },
    personalization: {
      type: {
        memories: {
          type: Boolean,
          default: true,
        },
        statefulCodeEnvironment: {
          type: String,
          enum: STATEFUL_CODE_ENVIRONMENTS,
          default: 'user',
        },
        /** TENANT-ONLY: the sites whose pictures a card shows this person without a press. */
        pictureSites: {
          type: [String],
          default: undefined,
        },
        /** TENANT-ONLY: the time zone of the person's browser at their last message, for the start of their day. */
        timezone: {
          type: String,
          maxlength: 64,
        },
        /** TENANT-ONLY: the language of the page at the person's last message, for what is written for them. */
        language: {
          type: String,
          maxlength: 8,
        },
        /** TENANT-ONLY: the person's own switch for Vera's rounds; on unless they turned it off. */
        initiative: {
          type: Boolean,
        },
        /** TENANT-ONLY: whether what cannot wait is pushed to their devices; on unless they turned it off. */
        initiativePush: {
          type: Boolean,
        },
        /** TENANT-ONLY: how this person's first agent looks, how it answers them and what it may not use for them. */
        vera: {
          type: VeraSchema,
          default: undefined,
        },
        /**
         * TENANT-ONLY: the first minutes (`docs/develop/head/new-chat.md`): the screen a new account is at, until it finishes or
         * leaves them. Written only as an account is made and absent otherwise, so no default: a default would reach the
         * accounts of before.
         */
        firstMinutes: {
          type: String,
          maxlength: 16,
        },
      },
      default: {},
    },
    favorites: {
      type: [
        {
          _id: false,
          agentId: { type: String, maxlength: 256 },
          model: { type: String, maxlength: 256 },
          endpoint: { type: String, maxlength: 256 },
          spec: { type: String, maxlength: 256 },
        },
      ],
      default: [],
    },
    /** Display order for the sidebar's Pinned section: favorite and pinned-chat
     *  entry keys interleaved (`agent:`, `spec:`, `model:`, `convo:` prefixes).
     *  Keys whose item no longer exists are ignored; unlisted items keep their
     *  natural order after the listed ones. */
    pinnedOrder: {
      type: [String],
      default: [],
      /** Display-only, and allowed to grow large. Every authentication request
       *  loads the user document, so leaving this selected would put hundreds
       *  of kilobytes on paths that never read it. The pinned-order handler
       *  asks for it explicitly with `+pinnedOrder`. */
      select: false,
    },
    /**
     * TENANT-ONLY: the import of their agents of the old builder (`api/server/services/ownAgentImport.js`). `done` once the first
     * pass brought what fits; `came` the agents that lost something on the way, `shared` those of somebody else's they had and no
     * longer have, `left` the old agents they said to leave as they are. Read only for the Agents page's notice.
     */
    agentImport: {
      type: new Schema(
        {
          done: Boolean,
          came: [new Schema({ agent: String, name: String, lost: [String] }, { _id: false })],
          shared: [new Schema({ agent: String, name: String, by: String }, { _id: false })],
          left: [String],
        },
        { _id: false },
      ),
      default: undefined,
      select: false,
    },
    skillStates: {
      type: Map,
      of: Boolean,
      default: () => new Map(),
    },
    /** Field for external source identification (for consistency with TPrincipal schema) */
    idOnTheSource: {
      type: String,
      sparse: true,
    },
    tenantId: {
      type: String,
      index: true,
      validate: {
        validator: (value: string | undefined) => !isReservedTenantId(value),
        message: 'Reserved tenant identifier',
      },
    },
  },
  { timestamps: true },
);

/* TENANT-ONLY */
guardExtraRoles(userSchema);

userSchema.index({ email: 1, tenantId: 1 }, { unique: true });
userSchema.index({ role: 1, tenantId: 1 });
userSchema.index({ idOnTheSource: 1, openidIssuer: 1, tenantId: 1 });
/* Tenant first: the popular sort's only predicates are the caller's tenant and
   `favorites.agentId: { $exists: true }`, and a multikey existence field in the leading
   position cannot seek into one tenant, so the count would scan favourites across all of
   them. The rare cleanup that pulls a deleted agent from every user names the tenant too;
   the one that does not (`$in` over a batch of ids) is a maintenance write, not a page. */
userSchema.index({ tenantId: 1, 'favorites.agentId': 1 });
applySearchTokens(userSchema, USER_SEARCH_TOKEN_FIELDS);

const oAuthIdFields = [
  'googleId',
  'facebookId',
  'openidId',
  'samlId',
  'ldapId',
  'githubId',
  'discordId',
  'appleId',
] as const;

for (const field of oAuthIdFields) {
  if (field === 'openidId') {
    userSchema.index(
      { openidId: 1, openidIssuer: 1, tenantId: 1 },
      { unique: true, partialFilterExpression: { openidId: { $exists: true } } },
    );
    continue;
  }

  userSchema.index(
    { [field]: 1, tenantId: 1 },
    { unique: true, partialFilterExpression: { [field]: { $exists: true } } },
  );
}

export default userSchema;
