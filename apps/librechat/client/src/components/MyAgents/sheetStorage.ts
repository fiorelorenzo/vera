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
    Object.entries(prepared.asked).filter(([server, { level }]) =>
      connectors.some((each) => each.server === server && each.level === level),
    ),
  ),
});

export const sheetKey = (userId: string | undefined, sheet: string): string =>
  `${PREFIX}${userId ?? ''}.${sheet}`;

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
