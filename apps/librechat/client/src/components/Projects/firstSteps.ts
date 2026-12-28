/**
 * TENANT-ONLY. What a project's first moments keep in the browser: the words that are becoming its brief, a sharing that did not
 * happen while it was made, and whether its owner put the first question aside. Nothing here is the record of anything.
 */
import type { TPrincipal } from 'librechat-data-provider';

export type FirstBrief = {
  /** The words sent, which come back to the question if nothing was written from them. */
  text: string;
  at: number;
  /** Others read the project: the person stays in the chat, where a write asks for their yes. */
  stay: boolean;
  /** The chat the words started, once its turn was taken. */
  conversationId?: string;
};

/** How long after sending a chat of the project may still be the one the words started. */
const TAKEN_WITHIN_MS = 2 * 60 * 1000;

const BRIEF_KEY = 'vera.firstBrief.';
const SHARE_KEY = 'vera.shareFailed.';
const SENDING_KEY = 'vera.firstBriefSending';

/** A browser with storage blocked keeps nothing, and the page works without it. */
function read<T>(storage: () => Storage, key: string): T | null {
  try {
    const raw = storage().getItem(key);
    return raw == null ? null : (JSON.parse(raw) as T);
  } catch {
    return null;
  }
}

function write(storage: () => Storage, key: string, value: unknown) {
  try {
    if (value == null) {
      storage().removeItem(key);
    } else {
      storage().setItem(key, JSON.stringify(value));
    }
  } catch {
    /* nothing is kept */
  }
}

const session = () => sessionStorage;

export const readFirstBrief = (projectId: string) =>
  read<FirstBrief>(session, BRIEF_KEY + projectId);

export function sendFirstBrief(projectId: string, text: string, stay: boolean) {
  write(session, BRIEF_KEY + projectId, { text, stay, at: Date.now() } satisfies FirstBrief);
  write(session, SENDING_KEY, projectId);
}

export const forgetFirstBrief = (projectId: string) => write(session, BRIEF_KEY + projectId, null);

/** The project whose words are waiting for their chat, if any. */
export const sendingProject = () => read<string>(session, SENDING_KEY);

/**
 * Says which chat took the words; answers them, or null where this chat is not theirs: it must open with those very words, so a
 * chat the person switched to meanwhile is never taken for it.
 */
export function takeFirstBrief(
  projectId: string,
  conversationId: string,
  openedWith: string,
): FirstBrief | null {
  const pending = readFirstBrief(projectId);
  if (sendingProject() !== projectId || !pending || openedWith.trim() !== pending.text) {
    return null;
  }
  write(session, SENDING_KEY, null);
  if (Date.now() - pending.at > TAKEN_WITHIN_MS) {
    return null;
  }
  const taken = { ...pending, conversationId };
  write(session, BRIEF_KEY + projectId, taken);
  return taken;
}

export const readShareFailed = (projectId: string) =>
  read<TPrincipal[]>(session, SHARE_KEY + projectId);

export const keepShareFailed = (projectId: string, principals: TPrincipal[] | null) =>
  write(session, SHARE_KEY + projectId, principals);

/**
 * Whether the project page asks what it is about: the owner's, while the service still offers the first brief and nothing else
 * has been written, or while words sent from the question have not become the brief.
 */
export function asksFirstQuestion({
  shared,
  offered,
  pending,
  pages,
}: {
  shared: boolean;
  offered: boolean;
  pending: boolean;
  pages: ReadonlyArray<{ op: string | null }> | undefined;
}): boolean {
  return !shared && offered && (pending || pages?.every((page) => page.op === 'frame') === true);
}
