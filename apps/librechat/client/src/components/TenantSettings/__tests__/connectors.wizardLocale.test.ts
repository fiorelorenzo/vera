import fs from 'fs';
import path from 'path';
import en from '~/locales/en/translation.json';
import italianJson from '~/locales/it/translation.json';

const root = path.resolve(__dirname, '..');
const sources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });

// The connector wizards' keys: `cw` for the list's and the address's, `gw` for the Google account's (LOR-800), `pg` for the PostgreSQL connector's (LOR-834).
const PREFIXES = ['com_tenant_settings_cw_', 'com_tenant_settings_gw_', 'com_tenant_settings_pg_'];
const used = new Set(
  sources(root).flatMap(
    (file) =>
      fs.readFileSync(file, 'utf8').match(/com_tenant_settings_(?:cw|gw|pg)_[a-z0-9_]+/g) ?? [],
  ),
);
const placeholders = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
const english = en as Record<string, string>;
const italian = italianJson as Record<string, string>;
const ofWizards = (all: Record<string, string>) =>
  Object.keys(all).filter((key) => PREFIXES.some((prefix) => key.startsWith(prefix)));

describe('the strings of the connector wizards', () => {
  it('exist in English and Italian for every key the code names', () => {
    /** A plural family is named by its base: the language's own `_one`, `_other`... forms are what exist. */
    const has = (table: Record<string, string>, key: string) =>
      key in table || `${key}_other` in table;
    expect([...used].filter((key) => !has(english, key))).toEqual([]);
    expect([...used].filter((key) => !has(italian, key))).toEqual([]);
  });

  it('are the same set in both languages, each with the same placeholders', () => {
    expect(ofWizards(italian).sort()).toEqual(ofWizards(english).sort());
    for (const key of ofWizards(english)) {
      expect([key, placeholders(italian[key])]).toEqual([key, placeholders(english[key])]);
    }
  });

  it('have no key that nothing uses, apart from the plural forms', () => {
    const unused = ofWizards(english).filter(
      (key) =>
        !used.has(key) &&
        !(/_(one|other)$/.test(key) && used.has(key.replace(/_(one|other)$/, ''))),
    );
    expect(unused).toEqual([]);
  });

  it('have no em dash and no secret-shaped text', () => {
    for (const key of ofWizards(english)) {
      expect(english[key]).not.toMatch(/\u2014|sk-|secret-/);
      expect(italian[key]).not.toMatch(/\u2014/);
    }
  });
});
