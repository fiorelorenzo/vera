import type { Document, Types } from 'mongoose';

/** TENANT-ONLY (docs/develop/head/machines.md, "Machines"). What a machine of a person receives, and what its client configured for one agent. */
export interface IMachineReceives {
  memory: boolean;
  skills: boolean;
  rules: boolean;
  /** The connectors the person has in Vera. Absent on a machine made before this existed, which does not receive them. */
  connectors?: boolean;
}

export interface IMachineAgent {
  name: string;
  version?: string;
  configured: IMachineReceives;
}

/** What a client reports of a hook for an agent. `skipped`: on, but not installed on purpose (no python3, a file of that name that is not the client's, no skills or rules to point at). */
export type MachineHookState = 'installed' | 'edited' | 'off' | 'absent' | 'skipped';

export interface IMachineHookState {
  agent: string;
  hook: string;
  state: MachineHookState;
}

/** A machine a person connected: one key (kept as its SHA-256 only) gives it memory, skills and rules through the head's relay. */
export interface IMachine {
  _id?: Types.ObjectId;
  /** The head user id of the person it belongs to. */
  user: string;
  /** A slug of the name at the time it was made, unique per person; never changes on a rename. */
  id: string;
  name: string;
  os?: string;
  hostname?: string;
  clientVersion?: string;
  agents: IMachineAgent[];
  receives: IMachineReceives;
  keyHash: string;
  keyPrefix: string;
  lastSeenAt?: Date | null;
  lastSyncAt?: Date | null;
  endCountsFrom?: Date;
  endToldAt?: Date;
  revokedAt?: Date | null;
  skills?: {
    authored: number;
    agent: number;
    learned: number;
    vendored: number;
    product: number;
    team: number;
  };
  revision?: string;
  /** The hooks the person switched, by id; an id that is absent is on. */
  hooks?: Map<string, boolean>;
  hooksChangedAt?: Date;
  hookStates?: IMachineHookState[];
  /** The relay's services switched off for this machine; absent is on. */
  doors?: {
    browser?: boolean;
    secrets?: boolean;
    models?: boolean;
    ask?: boolean;
    artifacts?: boolean;
  };
  servicesChangedAt?: Date;
  rotationHash?: string;
  keyPending?: boolean;
  rotatedAt?: Date;
  /** Taken off the person's lists; the row stays so its id is never another machine's. */
  removedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
}

export interface IMachineDocument extends Omit<IMachine, '_id' | 'id'>, Document {
  id: string;
}

export type MachinePairingState =
  | 'open'
  | 'requested'
  | 'approved'
  | 'collected'
  | 'refused'
  | 'expired'
  | 'burned';

/**
 * A pairing ticket and, once a machine used it, the request it made: one document for the whole story, so a ticket can be spent once
 * and a key handed over once by atomic updates of one row. Only hashes of the ticket and the poll token are stored.
 */
export interface IMachinePairing {
  _id?: Types.ObjectId;
  user: string;
  /** The id the page names the request by. */
  requestId: string;
  ticketHash: string;
  name: string;
  receives: IMachineReceives;
  state: MachinePairingState;
  ticketExpiresAt: Date;
  hostname?: string;
  os?: string;
  agents?: IMachineAgent[];
  code?: string;
  pollTokenHash?: string;
  requestedAt?: Date;
  requestExpiresAt?: Date;
  approvedAt?: Date;
  collectBy?: Date;
  machineId?: string;
  /** When the row is removed: far past every deadline above. */
  deleteAt: Date;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
}

export interface IMachinePairingDocument extends Omit<IMachinePairing, '_id'>, Document {}

export interface IMachineCall {
  user: string;
  machine: string;
  server: string;
  tool: string;
  result: 'ok' | 'error' | 'timeout' | 'refused';
  at?: Date;
  tenantId?: string;
}

export interface IMachineCallDocument extends IMachineCall, Document {}
