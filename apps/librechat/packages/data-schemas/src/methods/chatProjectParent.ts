/**
 * TENANT-ONLY: projects nest (a client with its engagements, or whatever a person makes of it). A project keeps its pages and
 * chats wherever it sits, since both are keyed by its own id; what is refused is a parent that is not the person's, a cycle and a
 * tree deeper than `MAX_CHAT_PROJECT_DEPTH`.
 */
import { heldByNoTeam } from '~/tenant/teamsHeld';
import type { Model } from 'mongoose';
import type { IChatProject, IChatProjectDocument } from '~/types';

export const MAX_CHAT_PROJECT_DEPTH = 4;

export type ChatProjectParentProblem = 'not_found' | 'cycle' | 'depth';

export class ChatProjectParentError extends Error {
  constructor(readonly reason: ChatProjectParentProblem) {
    super(`Project parent refused: ${reason}`);
    this.name = 'ChatProjectParentError';
  }
}

type Link = Pick<IChatProject, '_id' | 'parentProjectId'>;

const moving = new Map<string, Promise<unknown>>();

/** One move at a time per person: two checks of the same tree could each pass and together close a loop. */
export function oneMoveAtATime<T>(user: string, move: () => Promise<T>): Promise<T> {
  const run = (moving.get(user) ?? Promise.resolve()).then(move, move);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  moving.set(user, settled);
  void settled.then(() => moving.get(user) === settled && moving.delete(user));
  return run;
}

/** Refuses `parentId` as the parent of `projectId` (absent for a project being created). */
export async function assertChatProjectParent(
  ChatProject: Model<IChatProjectDocument>,
  user: string,
  parentId: string,
  projectId?: string,
): Promise<void> {
  const rows = await ChatProject.find({ user, ...heldByNoTeam() })
    .select('_id parentProjectId')
    .lean<Link[]>();
  const parents = new Map(rows.map((row) => [String(row._id), row.parentProjectId ?? null]));
  if (!parents.has(parentId)) {
    throw new ChatProjectParentError('not_found');
  }
  const above = new Set<string>();
  for (let id: string | null = parentId; id && !above.has(id); id = parents.get(id) ?? null) {
    above.add(id);
  }
  if (projectId && above.has(projectId)) {
    throw new ChatProjectParentError('cycle');
  }

  const children = new Map<string, string[]>();
  for (const [id, parent] of parents) {
    if (parent) {
      children.set(parent, [...(children.get(parent) ?? []), id]);
    }
  }
  const height = (id: string, seen: Set<string>): number => {
    seen.add(id);
    const below = (children.get(id) ?? []).filter((child) => !seen.has(child));
    return 1 + Math.max(0, ...below.map((child) => height(child, seen)));
  };
  const own = projectId ? height(projectId, new Set()) : 1;
  if (above.size + own > MAX_CHAT_PROJECT_DEPTH) {
    throw new ChatProjectParentError('depth');
  }
}
