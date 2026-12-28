/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * What a tab keeps of an agent's sheet until it is saved or discarded: under the person's id and the sheet, and gone with
 * their session.
 */
import type { AgentConnector, AgentFields, AskedConnectors } from '~/data-provider';

const PREFIX = 'vera.agentSheet.';

export type KeptSheet = {
  /** The saved agent the words were typed over (`updatedAt`); empty for a new one. */
  version: string;
  /** What the sheet started from. */
  base: AgentFields;
  values: AgentFields;
  /** Services a copy was made without, by name. */
  notCopied?: string[];
  without?: string[];
  unchecked?: string[];
  without?: string[];
  unchecked?: string[];
  /** The agent these words were typed for was deleted elsewhere: a save makes a new one. */
  gone?: boolean;
  /** Vera prepared this sheet from a sentence; `asked` holds the words of each connector until it is changed. */
  prepared?: { failed?: boolean; asked: AskedConnectors };
};

/** `prepared` without the words of the connectors that are no longer as Vera turned them on. */
export const stillAsked = (
  prepared: NonNullable<KeptSheet['prepared']>,
  connectors: AgentConnector[],
): NonNullable<KeptSheet['prepared']> => ({
  ...prepared,
  asked: Object.fromEntries(
    Object.entries(prepared.asked).filter(
      /* Off is the level null, so an entry for a connector left off stays while it is off. */
      ([server, { level }]) =>
        (connectors.find((each) => each.server === server)?.level ?? null) === level,
    ),
  ),
});

export const sheetKey = (userId: string | undefined, sheet: string): string =>
  `${PREFIX}${userId ?? ''}.${sheet}`;

/** Whether two sheets say the same, whatever the order their keys were written in. */
export const sameFields = (one: AgentFields, other: AgentFields): boolean => {
  const sorted = (fields: AgentFields) =>
    JSON.stringify(fields, (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value,
    );
  return sorted(one) === sorted(other);
};

/** What a tab keeps of the trial beside the sheet `storageKey`, until the sheet is saved or the trial started again. */
export type KeptTrial = {
  /** The draft it runs on. */
  draft: string;
  /** Its conversation, once the head gave it one. */
  conversationId?: string;
  /** The sheet as the last message was sent with. */
  said: AgentFields;
};

export const trialKey = (storageKey: string): string => `${storageKey}.trial`;

export function keptTrial(storageKey: string): KeptTrial | null {
  try {
    const kept = JSON.parse(sessionStorage.getItem(trialKey(storageKey)) ?? 'null');
    return kept?.draft && kept.said ? kept : null;
  } catch {
    return null;
  }
}

export const keepTrial = (storageKey: string, kept: KeptTrial): void =>
  sessionStorage.setItem(trialKey(storageKey), JSON.stringify(kept));

export function keptSheet(key: string): KeptSheet | null {
  try {
    const kept = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    return kept?.base && kept.values ? kept : null;
  } catch {
    return null;
  }
}

export const keepSheet = (key: string, kept: KeptSheet): void =>
  sessionStorage.setItem(key, JSON.stringify(kept));

/** Every sheet this tab keeps, at the end of a session: instructions are the person's own words. */
export function clearAgentSheets(): void {
  Object.keys(sessionStorage)
    .filter((key) => key.startsWith(PREFIX))
    .forEach((key) => sessionStorage.removeItem(key));
}
