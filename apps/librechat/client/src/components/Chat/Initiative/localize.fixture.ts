/** The real strings of both locales, with named values filled in the way i18next does. */
export function localize(key: string, values?: Record<string, string | number>): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  const table = (globalThis as { __lang?: string }).__lang === 'it' ? it : en;
  const plural =
    values?.count === undefined
      ? undefined
      : table[`${key}_${values.count === 1 ? 'one' : 'other'}`];
  return (plural ?? table[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_match: string, name: string) =>
    String(values?.[name] ?? ''),
  );
}
