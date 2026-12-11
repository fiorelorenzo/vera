import type { HistoryEntry } from './model';
import { actorOf } from './model';

/**
 * What the learner and the coding agents changed across the person's skills (LOR-1079), read from the library's history: one item per commit that
 * wrote, edited or deleted a skill and whose actor is not the person. The skill's name is in the commit's subject (`skill(<library>/<name>): update`);
 * an undo commit names none, and says which commit it takes back, so that one is shown as undone and not offered again.
 */
export type ChangeKind = 'create' | 'edit' | 'delete';

export type Change = {
  commit: string;
  name: string;
  kind: ChangeKind;
  at: string;
  /** Who made it: the learner (`learned`) or a coding agent or an assignment (`agent`). */
  by: 'learner' | 'agent';
  entry: HistoryEntry;
  why: string | null;
  /** A later commit took it back. */
  undone: boolean;
};

const SUBJECT = /^skill\((?:[^)]*\/)?([^/)]+)\): (create|update|delete)$/;
const REVERT = /^skill\([^)]*\): revert ([0-9a-f]{7,40})$/;
const KIND: Record<string, ChangeKind> = { create: 'create', update: 'edit', delete: 'delete' };

/** The changes of non-person actors, newest first, from the library's history (newest first). */
export function changesOf(entries: HistoryEntry[]): Change[] {
  const undone = new Set(
    entries.flatMap((entry) => {
      const reverted = REVERT.exec(entry.subject)?.[1];
      return reverted ? [reverted.slice(0, 7)] : [];
    }),
  );
  const changes: Change[] = [];
  for (const entry of entries) {
    const found = SUBJECT.exec(entry.subject);
    if (!found) {
      continue;
    }
    const actor = actorOf(entry.actor);
    if (actor.kind !== 'learner' && actor.kind !== 'agent' && actor.kind !== 'run') {
      continue;
    }
    changes.push({
      commit: entry.commit,
      name: found[1],
      kind: KIND[found[2]],
      at: entry.at,
      by: actor.kind === 'learner' ? 'learner' : 'agent',
      entry,
      why: entry.why,
      undone: undone.has(entry.commit.slice(0, 7)),
    });
  }
  return changes;
}

/** How many changes the person has not seen: newer than the moment they last marked the feed as seen, and not already taken back. */
export function unseenCount(changes: Change[], seenAt: string | null): number {
  const since = seenAt === null ? -Infinity : Date.parse(seenAt);
  return changes.filter((change) => !change.undone && Date.parse(change.at) > since).length;
}
