/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * The question ready in the composer after the four screens: from a fixed list, by what is connected, never a model's.
 */
import type { TranslationKeys } from '~/hooks';
import type { HelpRow } from './help';

/**
 * @param hour the person's local hour. A Google account brings both mail and calendar: before noon the question is what
 * arrived today, from noon what is on tomorrow.
 */
export function firstQuestion(rows: HelpRow[], hour: number): TranslationKeys {
  const connected = rows.filter((row) => row.connected).map((row) => row.kind);
  if (connected.includes('mail')) {
    return hour < 12 ? 'com_welcome_question_mail' : 'com_welcome_question_calendar';
  }
  return connected.length > 0 ? 'com_welcome_question_waiting' : 'com_welcome_question_none';
}
