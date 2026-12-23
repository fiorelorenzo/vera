/**
 * TENANT-ONLY. The language the server writes to a person in (approval cards, the second reader's line, the push that goes with
 * a pause, a refusal): the one they chose in the head, else their browser's, else the installation's.
 *
 * The chosen language is kept by the browser alone (the `lang` cookie the head's language setting writes), so a run no browser
 * started (a scheduled chat, a connected machine) has neither of the first two and reads `TENANT_DEFAULT_LOCALE`.
 */
export type ServerLanguage = 'en' | 'it';

interface LanguageHeaders {
  cookie?: string;
  'accept-language'?: string;
}

const CHOSEN_COOKIE = /(?:^|;)\s*lang=([^;]*)/;

/** `it-IT,it;q=0.9` -> `it`; nothing for an absent tag and for `*`, which Node's own `fetch` sends for no preference. */
function primaryTag(value: string | undefined): string | undefined {
  const tag = value?.split(',')[0]?.split(';')[0]?.trim().toLowerCase().split(/[-_]/)[0];
  return tag && tag !== '*' ? tag : undefined;
}

/** The first of the three that names a language decides; English for one the server has no words in. */
export function personLanguage(
  headers: LanguageHeaders | undefined,
  installation: string | undefined = process.env.TENANT_DEFAULT_LOCALE,
): ServerLanguage {
  const tag =
    primaryTag(CHOSEN_COOKIE.exec(headers?.cookie ?? '')?.[1]) ??
    primaryTag(headers?.['accept-language']) ??
    primaryTag(installation);
  return tag === 'it' ? 'it' : 'en';
}
