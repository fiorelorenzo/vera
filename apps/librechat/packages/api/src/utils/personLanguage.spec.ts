import { personLanguage } from './personLanguage';

describe('personLanguage', () => {
  it('takes the language chosen in the head over the browser’s and the installation’s', () => {
    const headers = { cookie: 'a=1; lang=it-IT; b=2', 'accept-language': 'en-US,en;q=0.9' };
    expect(personLanguage(headers, 'en')).toBe('it');
  });

  it('takes the installation’s over the browser’s when none was chosen, as the page does', () => {
    expect(personLanguage({ 'accept-language': 'en-US,en;q=0.9' }, 'it')).toBe('it');
    expect(personLanguage({ 'accept-language': 'it-IT' }, 'en')).toBe('en');
    expect(personLanguage({}, 'it')).toBe('it');
    expect(personLanguage(undefined, 'it')).toBe('it');
  });

  it('takes the browser’s where the installation names no language', () => {
    expect(personLanguage({ 'accept-language': 'it-IT,it;q=0.9' }, undefined)).toBe('it');
    expect(personLanguage({ 'accept-language': 'fr-FR' }, '')).toBe('en');
    expect(personLanguage({ 'accept-language': '*' }, undefined)).toBe('en');
  });

  it('does not read another cookie whose name ends in lang', () => {
    expect(personLanguage({ cookie: 'ui_lang=it' }, 'en')).toBe('en');
  });
});
