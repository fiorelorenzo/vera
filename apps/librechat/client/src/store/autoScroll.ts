import { createStorageAtom } from './jotai-utils';

/** On unless the person turned it off: a key that was never written reads as this default without being stored, so only a
 *  deliberate choice (either way) is ever persisted and the default can still be changed for those who never chose. */
const DEFAULT_AUTO_SCROLL = true;

/**
 * Whether opening a conversation lands the reader on its newest message.
 * Persisted under the same `autoScroll` key the Recoil atom used, so a stored
 * preference survives the migration.
 */
export const autoScrollAtom = createStorageAtom<boolean>('autoScroll', DEFAULT_AUTO_SCROLL);
