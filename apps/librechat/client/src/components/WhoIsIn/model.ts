/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Who is in".
 *
 * Everything that can enter for one person, put into one shape from the routes that already answer for each kind.
 */

export type Level = 'closed' | 'read' | 'write' | 'send' | 'open';

export type OutsideFunction = {
  id: string;
  kind: 'memory' | 'skills' | 'projects' | 'connector' | 'voice';
  name?: string;
  most: Level;
  level: Level;
  /** The levels something is served at today; empty where nothing is yet. */
  served: Level[];
  /** A connector the person has to sign in to before an app gets anything of it. */
  signIn?: boolean;
};

export type AppAccess = {
  id: string;
  name: string;
  publisher: string | null;
  known: boolean;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  endedAt: string | null;
  endedReason: string | null;
  /** What it saved into the person's memory; absent where it saved nothing. */
  memories?: Memories;
};

/**
 * Memories one access saved: those a removal would take, those removed that can be put back, whether some are still being saved and
 * whether a removal is under way. `paused` alone while the person has their memory off.
 */
export type Memories = {
  saved?: number;
  removed?: number;
  saving?: boolean;
  working?: boolean;
  /** The last removal or putting back ended in an error. */
  failed?: boolean;
  paused?: boolean;
};

export type ApiKey = {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt?: string | null;
  expiresAt?: string | null;
  /** Made before the rules of everything outside, and the date it closes on once they apply. */
  old?: boolean;
  closed?: 'rules' | 'endless';
};

export type MachineRecord = {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
  /** When its key ends unless the machine is used before. */
  endsAt?: string | null;
  revokedAt: string | null;
};

export type ChatLink = {
  shareId: string;
  title?: string;
  createdAt: string;
  closesAt?: string | null;
  expiredAt?: string | null;
  public?: boolean;
};

export type Artifact = {
  slug: string;
  title: string;
  createdAt: string;
  role: 'owner' | 'reader';
  public?: boolean;
  publicExpiresAt?: string;
};

export type Guest = { id: string; email: string; name?: string | null; expiresAt: string };

export type Sources = {
  apps?: AppAccess[];
  keys?: ApiKey[];
  machines?: MachineRecord[];
  chats?: ChatLink[];
  artifacts?: Artifact[];
  guests?: Guest[];
};

export type EntryKind = 'app' | 'key' | 'machine' | 'chat' | 'page' | 'guest';

export type Entry = {
  kind: EntryKind;
  id: string;
  name: string;
  /** Who publishes an app's description; null otherwise. */
  publisher: string | null;
  known: boolean;
  since: string | null;
  /** Null: never used. Undefined: this kind keeps no last use. */
  lastUsed?: string | null;
  /** Null: no date of its own ends it. */
  ends: string | null;
  /** A key made before the rules of everything outside. */
  old?: boolean;
  /** A chat link anyone can open, whose end cannot be removed. */
  anyone?: boolean;
  endedAt: string | null;
  endedReason: string | null;
  memories?: Memories;
};

const RECENT_MS = 30 * 24 * 60 * 60 * 1000;

const past = (date: string | null | undefined, now: number) =>
  date != null && Date.parse(date) <= now;

const entry = (values: Partial<Entry> & Pick<Entry, 'kind' | 'id' | 'name'>): Entry => ({
  publisher: null,
  known: false,
  since: null,
  ends: null,
  endedAt: null,
  endedReason: null,
  ...values,
});

/** An end that has passed makes the entry an ended one, `expired`, unless it says it ended another way. */
const dated = (values: Entry, now: number): Entry =>
  values.endedAt == null && past(values.ends, now)
    ? { ...values, endedAt: values.ends, endedReason: 'expired' }
    : values;

/** Every entry there is, the ones that ended within the last thirty days included. */
export function entriesOf(sources: Sources, now = Date.now()): Entry[] {
  const all: Entry[] = [
    ...(sources.apps ?? []).map((app) =>
      entry({
        kind: 'app',
        id: app.id,
        name: app.name,
        publisher: app.publisher,
        known: app.known,
        since: app.createdAt,
        lastUsed: app.lastUsedAt,
        ends: app.expiresAt,
        endedAt: app.endedAt,
        endedReason: app.endedReason,
        memories: app.memories,
      }),
    ),
    ...(sources.keys ?? []).map((key) =>
      entry({
        kind: 'key',
        id: key.id,
        name: key.name,
        since: key.createdAt,
        lastUsed: key.lastUsedAt ?? null,
        ends: key.expiresAt ?? null,
        old: key.old === true,
        ...(key.closed ? { endedAt: new Date(now).toISOString(), endedReason: key.closed } : {}),
      }),
    ),
    ...(sources.machines ?? []).map((machine) =>
      entry({
        kind: 'machine',
        id: machine.id,
        name: machine.name,
        since: machine.createdAt,
        lastUsed: machine.lastSeenAt,
        ends: machine.endsAt ?? null,
        endedAt: machine.revokedAt,
        endedReason: machine.revokedAt ? 'closed' : null,
      }),
    ),
    ...(sources.chats ?? []).map((link) =>
      entry({
        kind: 'chat',
        id: link.shareId,
        name: link.title ?? '',
        since: link.createdAt,
        ends: link.closesAt ?? link.expiredAt ?? null,
        anyone: link.public === true,
      }),
    ),
    ...(sources.artifacts ?? [])
      .filter((item) => item.role === 'owner' && (item.public || past(item.publicExpiresAt, now)))
      .map((item) =>
        entry({
          kind: 'page',
          id: item.slug,
          name: item.title,
          since: item.createdAt,
          ends: item.publicExpiresAt ?? null,
          anyone: true,
        }),
      ),
    ...(sources.guests ?? []).map((guest) =>
      entry({
        kind: 'guest',
        id: guest.id,
        name: guest.name || guest.email,
        ends: guest.expiresAt,
      }),
    ),
  ];
  return all
    .map((each) => dated(each, now))
    .filter((each) => each.endedAt == null || Date.parse(each.endedAt) > now - RECENT_MS);
}

export const isOpen = (each: Entry) => each.endedAt == null;

/** The tools that sign in as the person, as against what was shared with others. */
export const isTool = (each: Entry) =>
  each.kind === 'app' || each.kind === 'key' || each.kind === 'machine';

const RANK: Record<Level, number> = { closed: 0, read: 1, write: 2, send: 3, open: 1 };

/** Whether going from one level to another lets something be written or sent that was not before. */
export const addsWriting = (from: Level, to: Level) =>
  (to === 'write' || to === 'send') && RANK[to] > RANK[from];

/** A function's levels the person can choose here: what is served, within what the administrator allows. */
export function choosable(fn: OutsideFunction): Level[] {
  return fn.served.filter((level) => RANK[level] <= RANK[fn.most]);
}
