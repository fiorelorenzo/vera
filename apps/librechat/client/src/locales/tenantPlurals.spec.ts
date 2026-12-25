import English from './en/translation.json';
import Italian from './it/translation.json';

type Dictionary = Record<string, string>;

/** The footer of Settings counts staged changes with `count`, so each locale needs both forms of the phrase (1 is not a plural). */
describe('the Settings footer count', () => {
  it('has a singular and a plural phrase in English and Italian, and no unsplit key', () => {
    for (const dictionary of [English, Italian] as Dictionary[]) {
      expect(dictionary.com_tenant_settings_staged).toBeUndefined();
      expect(dictionary.com_tenant_settings_staged_one).toContain('{{count}}');
      expect(dictionary.com_tenant_settings_staged_other).toContain('{{count}}');
    }
  });

  it('says "1 modifica da salvare" and "2 modifiche da salvare"', () => {
    const italian = Italian as Dictionary;
    expect(italian.com_tenant_settings_staged_one.replace('{{count}}', '1')).toBe(
      '1 modifica da salvare',
    );
    expect(italian.com_tenant_settings_staged_other.replace('{{count}}', '2')).toBe(
      '2 modifiche da salvare',
    );
    const english = English as Dictionary;
    expect(english.com_tenant_settings_staged_one.replace('{{count}}', '1')).toBe(
      '1 change to save',
    );
  });
});

/** Our two locales quote with straight double quotes. */
describe('the quotes of our locales', () => {
  it('has no angle quotes in English or Italian', () => {
    for (const dictionary of [English, Italian] as Dictionary[]) {
      expect(
        Object.keys(dictionary).filter((key) => /[\u00ab\u00bb]/.test(dictionary[key])),
      ).toEqual([]);
    }
  });
});
