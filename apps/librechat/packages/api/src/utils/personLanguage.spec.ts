import { personLanguage } from './personLanguage';

describe('personLanguage', () => {
  it('takes the language chosen in the head over the browser’s and the installation’s', () => {
    const headers = { cookie: 'a=1; lang=it-IT; b=2', 'accept-language': 'en-US,en;q=0.9' };
    expect(personLanguage(headers, 'en')).toBe('it');
  });

  it('takes the browser’s when none was chosen', () => {
    expect(personLanguage({ 'accept-language': 'it-IT,it;q=0.9' }, 'en')).toBe('it');
    expect(personLanguage({ 'accept-language': 'fr-FR' }, 'it')).toBe('en');
  });

  it('takes the installation’s where no browser asked', () => {
    expect(personLanguage({}, 'it')).toBe('it');
    expect(personLanguage(undefined, 'it')).toBe('it');
    expect(personLanguage({ 'accept-language': '*' }, 'it')).toBe('it');
    expect(personLanguage({}, undefined)).toBe('en');
  });

  it('does not read another cookie whose name ends in lang', () => {
    expect(personLanguage({ cookie: 'ui_lang=it' }, 'en')).toBe('en');
  });
});
