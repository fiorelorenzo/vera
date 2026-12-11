import type { TranslationKeys } from '~/hooks';
import { formatNumber } from '~/utils/format';

type Localize = (key: TranslationKeys, values?: Record<string, string | number>) => string;

/** The keys that come in a `_one` and an `_other` form, written with `{{n}}` for the number the way the person reads it ("14.620"). */
export type CountedKey =
  | 'com_memory_map_memories'
  | 'com_memory_map_themes'
  | 'com_memory_map_entities';

/** `n` things in the person's words: the form for one or for many, the number grouped by the language (the i18n `count` only picks the form). */
export function counted(
  localize: Localize,
  key: CountedKey,
  n: number,
  lang: string | undefined,
): string {
  const form = n === 1 ? 'one' : 'other';
  return localize(`${key}_${form}`, { count: n, n: formatNumber(n, lang) });
}
