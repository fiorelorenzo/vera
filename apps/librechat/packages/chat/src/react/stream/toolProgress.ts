import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import type { Family } from '../steer/family';

/**
 * TENANT-ONLY. The latest `on_tool_progress` message of a running tool call, keyed like a PTC trace (`ptcTraceKey`): provider call
 * ids repeat across turns. Session-scoped: nothing persists it, and a resumed stream says the whole state again with its next one.
 */
export const toolProgressByToolCallId: Family<string> = atomFamily((_key: string) =>
  atom<string>(''),
);
