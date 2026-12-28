/**
 * What the Machines tab draws and how it reads a machine. The shapes are the head's own (`GET /api/machines`, `docs/develop/head/machines.md`,
 * "Machines: pairing and the relay"); the state a row shows is worked out here from them, never sent by the head.
 */

export const FLAGS = ['memory', 'skills', 'rules', 'connectors'] as const;
export type Flag = (typeof FLAGS)[number];
/** A machine the head stored before connectors existed has no `connectors`: a missing value reads as false. */
export type Receives = Record<Exclude<Flag, 'connectors'>, boolean> & { connectors?: boolean };

export type MachineAgent = { name: string; version?: string; configured: Receives };

/** The origins of a skill, in the order a person reads them: theirs, their agents', learned from chats, external, the product's. */
export const SKILL_ORIGINS = [
  'authored',
  'agent',
  'learned',
  'vendored',
  'product',
  'team',
] as const;
export type SkillOrigin = (typeof SKILL_ORIGINS)[number];
export type SkillCounts = Record<SkillOrigin, number>;

/** The services of a machine's profile, each switched per machine: what it is sent, then the doors of the relay it may use. */
export const SERVICE_IDS = [
  ...FLAGS,
  'browser',
  'secrets',
  'models',
  'ask',
  'artifacts',
  'code',
] as const;
export type ServiceId = (typeof SERVICE_IDS)[number];

/** The hooks the `vera` client installs on a machine, by the id the head switches them with, in the order they are listed. */
export const HOOK_IDS = ['reflect-gate', 'gmail-format-guard', 'ui-render-reminder'] as const;
export type HookId = (typeof HOOK_IDS)[number];
/** What a client reports of one hook for one agent: `skipped` is on but not installed on purpose (no python3, a file of that name that is not the client's, no skills or rules). */
export const HOOK_STATES = ['installed', 'edited', 'off', 'absent', 'skipped'] as const;
export type HookState = (typeof HOOK_STATES)[number];
export type HookReport = { agent: string; hook: HookId; state: HookState };

export type Machine = {
  /** A slug of the name when it was made; never changes on a rename. */
  id: string;
  name: string;
  os: string | null;
  hostname: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  /** When the key ends unless the machine is used before; absent or null for one the head has not counted yet or that is disconnected. */
  endsAt?: string | null;
  lastSyncAt: string | null;
  clientVersion: string | null;
  agents: MachineAgent[];
  receives: Receives;
  keyPrefix: string;
  /** Set once the person disconnected it from the page: its key is refused, and the row stays until it reports its files cleaned or the person removes it. */
  revokedAt: string | null;
  /** How many skills of each origin its client reported receiving; null before it reported. */
  skills: SkillCounts | null;
  /** The library revision it last synced; null before it did. */
  revision: string | null;
  /** Whether each hook is on for this machine; one never switched is on. */
  hooks: Record<HookId, boolean>;
  /** What its client reported for each hook and agent at its last sync; empty before it reported (and for a client that predates the switches). */
  hookStates: HookReport[];
  /** When the person last changed a switch; the machine has not applied it until it syncs after this. */
  hooksChangedAt: string | null;
  /** Whether each service of the profile is on; absent from a head that does not send it. */
  services?: Record<ServiceId, boolean>;
  servicesChangedAt?: string | null;
  /** The key was rotated and the machine has not collected the new one yet. */
  keyPending?: boolean;
};

/** One connector call Vera relayed for a machine, newest first in `GET /api/machines/:id/calls`. */
export type MachineCall = {
  server: string;
  tool: string;
  result: 'ok' | 'error' | 'timeout' | 'refused';
  at: string;
};

/** The hooks' settings the person keeps in Vera for all of their machines (`GET /api/machines/hook-settings`). */
export type HookSettings = {
  gmail: {
    /** Vera connector names of the Google accounts whose signature carries no name, so the Gmail check lets the agent type its own closing. */
    typedClosingServers: string[];
  };
  updatedAt: string | null;
};

export type MachinesAnswer = {
  machines: Machine[];
  remotePath: string;
  /** The library's rules: the proposals waiting for the person, and its current revision; each is null when the skills service did not answer. */
  rules: { openProposals: number | null; currentRevision: string | null };
};

/** One line of what a machine wrote to the person's library, newest first in `GET /api/machines/:id/activity`. */
export type ActivityEntry = {
  commit: string;
  at: string;
  subject: string;
  actor: string;
  machine: string;
  why: string;
  op: string;
};

/** What the head answers to a made ticket: the one time the ticket is seen. */
export type Ticket = {
  ticket: string;
  /** Names the ticket without being it: the requests it makes are listed under it. */
  ticketId: string;
  name: string;
  receives: Receives;
  expiresAt: string;
};

/** A machine that asked to be connected with a ticket and waits for the person's yes. */
export type PairRequest = {
  id: string;
  /** The `ticketId` the head answered with the ticket that this request spent. */
  ticketId: string;
  code: string;
  name: string;
  receives: Receives;
  hostname: string | null;
  os: string | null;
  agents: MachineAgent[];
  createdAt: string;
  expiresAt: string;
};

export type MachineState = 'synced' | 'stale' | 'new' | 'attention' | 'ended' | 'revoked';

export const DAY_MS = 86_400_000;

/** A machine that has not synced for a day is stopped: its client syncs every ten minutes. */
export const STALE_AFTER_MS = DAY_MS;

/** An agent the machine found that lacks something the machine is meant to receive. */
export function agentGaps(machine: Pick<Machine, 'agents' | 'receives'>): MachineAgent[] {
  return machine.agents.filter((agent) =>
    FLAGS.some((f) => machine.receives[f] === true && agent.configured[f] !== true),
  );
}

/**
 * The state of a machine's row: one disconnected from this page whose files are not reported cleaned yet
 * (`revoked`, which wins over everything else); one whose key ended for want of use (`ended`); a connected machine that has not reported yet (`new`, or `stale` once it has been a
 * day); one that synced within the day (`synced`, or `attention` when an agent it found is missing something it should receive); and
 * one silent for a day (`stale`).
 */
export function machineState(machine: Machine, now: number = Date.now()): MachineState {
  if (machine.revokedAt) return 'revoked';
  if (machine.endsAt && Date.parse(machine.endsAt) <= now) return 'ended';
  const synced = machine.lastSyncAt ? Date.parse(machine.lastSyncAt) : Number.NaN;
  if (Number.isNaN(synced)) {
    return now - Date.parse(machine.createdAt) > STALE_AFTER_MS ? 'stale' : 'new';
  }
  if (now - synced > STALE_AFTER_MS) return 'stale';
  return agentGaps(machine).length > 0 ? 'attention' : 'synced';
}

/** Whether a switch the person changed has not reached the machine: it applies it at its next sync, which is after the change. */
export function hooksWaiting(machine: Pick<Machine, 'hooksChangedAt' | 'lastSyncAt'>): boolean {
  return changedSinceSync(machine.hooksChangedAt, machine);
}

/** Whether a change made at `at` is newer than the machine's last sync. */
export function changedSinceSync(
  at: string | null | undefined,
  machine: Pick<Machine, 'lastSyncAt'>,
): boolean {
  if (!at) return false;
  const changed = Date.parse(at);
  const synced = machine.lastSyncAt ? Date.parse(machine.lastSyncAt) : Number.NaN;
  return Number.isNaN(synced) || changed > synced;
}

/** The coding agent's name as the machine reports it; an unknown one keeps the name the machine gave it. */
const NAMES: Record<string, string> = {
  omp: 'omp',
};
export const agentName = (name: string): string =>
  Object.hasOwn(NAMES, name) ? NAMES[name] : name;

const INITIALS: Record<string, string> = { omp: 'om' };

/** Two letters that stand for the agent in a chip: its own mark where it has one, else the first two letters of its name. */
export const agentInitials = (name: string): string =>
  Object.hasOwn(INITIALS, name) ? INITIALS[name] : name.slice(0, 2).toUpperCase();

/** What the machine receives, in the order the wizard asks it. */
export const receivedFlags = (receives: Receives): Flag[] =>
  FLAGS.filter((f) => receives[f] === true);

/** The command a person runs on the machine: it carries the ticket, never a key (the machine gets its key only once the person approves). */
export const connectCommand = (origin: string, ticket: string): string =>
  `sh -c "$(curl -fsSL ${origin}/connect.sh)" -- ${ticket}`;

/** The HTTP status and the head's answer code (`TOO_MANY_TICKETS`, `INVALID_MACHINE_NAME`...) of a refused call; each is absent when the call never got an answer. */
export function failureOf(error: unknown): { status?: number; code?: string } {
  if (typeof error !== 'object' || error === null || !('response' in error)) return {};
  const { response } = error;
  if (typeof response !== 'object' || response === null) return {};
  const status =
    'status' in response && typeof response.status === 'number' ? response.status : undefined;
  const data = 'data' in response ? response.data : undefined;
  const hasCode = typeof data === 'object' && data !== null && 'code' in data;
  const code = hasCode && typeof data.code === 'string' ? data.code : undefined;
  return { status, code };
}
