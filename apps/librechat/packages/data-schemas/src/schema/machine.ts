import { Schema } from 'mongoose';
import type { IMachineCallDocument, IMachineDocument, IMachinePairingDocument } from '~/types';

const receivesDefinition = {
  memory: { type: Boolean, required: true },
  skills: { type: Boolean, required: true },
  rules: { type: Boolean, required: true },
  /** A machine made before connectors existed has no value, which reads as false. */
  connectors: { type: Boolean, default: false },
};

const agentDefinition = {
  name: { type: String, required: true, maxlength: 32 },
  version: { type: String, maxlength: 64 },
  configured: { type: new Schema(receivesDefinition, { _id: false }), required: true },
};

/** What a client reports of one of the product's hooks for one agent. */
const machineHookStates = ['installed', 'edited', 'off', 'absent', 'skipped'];

const hookStateDefinition = {
  agent: { type: String, required: true, maxlength: 32 },
  hook: { type: String, required: true, maxlength: 64 },
  state: { type: String, enum: machineHookStates, required: true },
};

/** TENANT-ONLY (docs/develop/head/machines.md, "Machines"). */
export const machineSchema: Schema<IMachineDocument> = new Schema<IMachineDocument>(
  {
    user: { type: String, required: true, immutable: true },
    id: { type: String, required: true, immutable: true },
    name: { type: String, required: true, maxlength: 60 },
    os: { type: String, maxlength: 64 },
    hostname: { type: String, maxlength: 253 },
    clientVersion: { type: String, maxlength: 64 },
    agents: { type: [new Schema(agentDefinition, { _id: false })], default: [] },
    receives: { type: new Schema(receivesDefinition, { _id: false }), required: true },
    /** SHA-256 of the key, hex. The key itself is never stored. */
    /** Changed only by a rotation (`rotateKey`, `collectKey`). */
    keyHash: { type: String, required: true, select: false },
    keyPrefix: { type: String, required: true },
    lastSeenAt: { type: Date, default: null },
    lastSyncAt: { type: Date, default: null },
    /** Where the count of the key's idle time starts when nothing later does: the pairing, or the first count of an older key. */
    endCountsFrom: { type: Date },
    /** When the person was last told the key ends soon. */
    endToldAt: { type: Date },
    /** Set when the person disconnects it: the key is refused from then on, and the row stays until the client reports its cleanup or the person removes it. */
    revokedAt: { type: Date, default: null },
    /** What the client reports of the skills it holds, by origin. */
    skills: {
      type: new Schema(
        {
          authored: { type: Number, required: true },
          agent: { type: Number, required: true },
          learned: { type: Number, required: true },
          vendored: { type: Number, required: true },
          product: { type: Number, required: true },
          team: { type: Number, default: 0 },
        },
        { _id: false },
      ),
      default: undefined,
    },
    /** The library revision the client last synced to. */
    revision: { type: String, maxlength: 64 },
    /** Which of the product's hooks are switched on for this machine; an id that is not here is on, as is every hook of a machine made before this. */
    hooks: { type: Map, of: Boolean },
    /** The relay's services switched off for this machine; absent is on. */
    doors: {
      browser: Boolean,
      secrets: Boolean,
      models: Boolean,
      ask: Boolean,
      artifacts: Boolean,
      code: Boolean,
    },
    servicesChangedAt: { type: Date },
    /** SHA-256 of the machine's rotation token, which alone collects the key a rotation makes. */
    rotationHash: { type: String },
    /** A rotation was asked and the machine has not collected its new key: the old one is refused already. */
    keyPending: { type: Boolean },
    /** When the key was last rotated: a stream opened before it is closed. */
    rotatedAt: { type: Date },
    /** Taken off the person's lists: the row stays so its id is never another machine's. */
    removedAt: { type: Date },
    /** When the person last changed a switch: the client has not applied it until it syncs after this. */
    hooksChangedAt: { type: Date },
    /** What the client reported after its last sync: each hook's state for each agent. */
    hookStates: { type: [new Schema(hookStateDefinition, { _id: false })], default: undefined },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

/** A person's machine ids are unique; the key lookup of the relay is by hash. */
machineSchema.index({ user: 1, id: 1, tenantId: 1 }, { unique: true });
machineSchema.index({ keyHash: 1 }, { unique: true });

const pairingStates = [
  'open',
  'requested',
  'approved',
  'collected',
  'refused',
  'expired',
  'burned',
];

/** TENANT-ONLY (docs/develop/head/machines.md, "Machines"): a pairing ticket and the request a machine made with it. */
export const machinePairingSchema: Schema<IMachinePairingDocument> =
  new Schema<IMachinePairingDocument>(
    {
      user: { type: String, required: true, immutable: true },
      requestId: { type: String, required: true, immutable: true },
      ticketHash: { type: String, required: true, immutable: true },
      name: { type: String, required: true, immutable: true, maxlength: 60 },
      receives: { type: new Schema(receivesDefinition, { _id: false }), required: true },
      state: { type: String, enum: pairingStates, required: true },
      ticketExpiresAt: { type: Date, required: true },
      hostname: { type: String, maxlength: 253 },
      os: { type: String, maxlength: 64 },
      agents: { type: [new Schema(agentDefinition, { _id: false })], default: undefined },
      code: { type: String, maxlength: 8 },
      pollTokenHash: { type: String },
      requestedAt: { type: Date },
      requestExpiresAt: { type: Date },
      approvedAt: { type: Date },
      collectBy: { type: Date },
      machineId: { type: String, maxlength: 40 },
      deleteAt: { type: Date, required: true },
      tenantId: { type: String, index: true },
    },
    { timestamps: true },
  );

machinePairingSchema.index({ ticketHash: 1 }, { unique: true });
machinePairingSchema.index({ pollTokenHash: 1 }, { sparse: true });
machinePairingSchema.index({ user: 1, state: 1 });
machinePairingSchema.index({ user: 1, requestId: 1 }, { unique: true });
machinePairingSchema.index({ deleteAt: 1 }, { expireAfterSeconds: 0 });

/** One connector call relayed for a machine: who, what and how it ended, never the arguments or the answer. Kept 90 days. */
export const machineCallSchema: Schema<IMachineCallDocument> = new Schema<IMachineCallDocument>({
  user: { type: String, required: true },
  machine: { type: String, required: true },
  server: { type: String, required: true },
  tool: { type: String, required: true },
  result: { type: String, enum: ['ok', 'error', 'timeout', 'refused'], required: true },
  at: { type: Date, default: Date.now, expires: 90 * 24 * 60 * 60 },
  tenantId: { type: String, index: true },
});
machineCallSchema.index({ user: 1, machine: 1, at: -1 });
