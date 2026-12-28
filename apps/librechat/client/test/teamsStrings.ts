/** The English strings as `useLocalize` of a spec, with the plural form picked from `count`. */
import strings from '../src/locales/en/translation.json';

const table = strings as Record<string, string>;

export function localizeEnglish(key: string, values?: Record<string, string | number>): string {
  const plural =
    values?.count == null ? undefined : `${key}_${values.count === 1 ? 'one' : 'other'}`;
  const text = (plural != null ? table[plural] : undefined) ?? table[key] ?? key;
  return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(values?.[name] ?? ''));
}
