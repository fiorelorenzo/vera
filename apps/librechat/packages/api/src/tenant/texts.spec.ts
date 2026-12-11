import { getTenantFooterTexts, getTenantTexts, parseTenantTexts } from './texts';

const texts = {
  default: 'it',
  welcome: { it: 'Ciao', en: 'Hi' },
  footer: { it: 'Vera, assistente', en: 'Vera, assistant' },
  voices: {
    chat: {
      label: { it: 'Vera', en: 'Vera, in English' },
      description: { it: 'Agenda', en: 'Calendar' },
    },
    seaview: { label: { it: 'Seaview', en: 'Seaview' } },
  },
};

describe('parseTenantTexts', () => {
  it('reads every field the renderer writes', () => {
    expect(parseTenantTexts(JSON.stringify(texts))).toEqual(texts);
  });

  it('reads a text with an apostrophe written as its JSON escape', () => {
    const raw = '{"default":"it","welcome":{"it":"l\\u0027agenda","en":"the calendar"}}';
    expect(parseTenantTexts(raw)?.welcome?.it).toBe("l'agenda");
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', '  \n'],
    ['not JSON', '{nope'],
    ['not an object', '[1]'],
    ['no default language', JSON.stringify({ welcome: { it: 'Ciao' } })],
    [
      'a default that is not a language',
      JSON.stringify({ default: '../x', welcome: { it: 'Ciao' } }),
    ],
    ['nothing translated', JSON.stringify({ default: 'it' })],
    ['an empty map', JSON.stringify({ default: 'it', welcome: {} })],
    ['a text that is not a string', JSON.stringify({ default: 'it', welcome: { it: 3 } })],
    [
      'a key that is not a language',
      JSON.stringify({ default: 'it', welcome: { 'it/../x': 'Ciao' } }),
    ],
    ['a voice that is not an object', JSON.stringify({ default: 'it', voices: { chat: 'Vera' } })],
  ])('ignores %s, so the head serves its one text', (_name, raw) => {
    expect(parseTenantTexts(raw)).toBeUndefined();
  });

  it('ignores a value too large to be a deployment text', () => {
    const big = JSON.stringify({ default: 'it', welcome: { it: 'x'.repeat(70 * 1024) } });
    expect(parseTenantTexts(big)).toBeUndefined();
  });
});

describe('getTenantTexts', () => {
  it('follows the variable it is given', () => {
    expect(getTenantTexts({})).toBeUndefined();
    expect(getTenantTexts({ TENANT_TEXTS: JSON.stringify(texts) })).toEqual(texts);
    expect(getTenantTexts({})).toBeUndefined();
  });
});

describe('getTenantFooterTexts', () => {
  it('keeps the footer and the default language only', () => {
    expect(getTenantFooterTexts({ TENANT_TEXTS: JSON.stringify(texts) })).toEqual({
      default: 'it',
      footer: texts.footer,
    });
  });

  it('is empty when the footer is in one language', () => {
    const raw = JSON.stringify({ default: 'it', welcome: texts.welcome });
    expect(getTenantFooterTexts({ TENANT_TEXTS: raw })).toBeUndefined();
  });
});
