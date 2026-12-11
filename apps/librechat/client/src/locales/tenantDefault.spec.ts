import { detectInitialLanguage } from './i18n';

const setNavigatorLanguage = (language: string) => {
  Object.defineProperty(window.navigator, 'language', { value: language, configurable: true });
};

const clearCookie = () => {
  document.cookie = 'lang=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
};

describe('the language a person opens the head in', () => {
  beforeEach(() => {
    localStorage.clear();
    clearCookie();
    delete window.__LIBRECHAT_CONFIG__;
    setNavigatorLanguage('en-US');
  });

  afterEach(() => {
    delete window.__LIBRECHAT_CONFIG__;
  });

  it('is the deployment default for a person with no choice, whatever the browser says', () => {
    window.__LIBRECHAT_CONFIG__ = { defaultLocale: 'it' };

    expect(detectInitialLanguage()).toBe('it');
  });

  it('is the browser language when the deployment sets no default', () => {
    setNavigatorLanguage('fr-FR');

    expect(detectInitialLanguage()).toBe('fr');
  });

  it('is the cookie when the person chose one, over the deployment default', () => {
    window.__LIBRECHAT_CONFIG__ = { defaultLocale: 'it' };
    document.cookie = 'lang=es; path=/';

    expect(detectInitialLanguage()).toBe('es');
  });

  it('is the stored choice when there is no cookie, over the deployment default', () => {
    window.__LIBRECHAT_CONFIG__ = { defaultLocale: 'it' };
    localStorage.setItem('lang', JSON.stringify('de'));

    expect(detectInitialLanguage()).toBe('de');
  });

  it('keeps a stored choice of English over an Italian default', () => {
    window.__LIBRECHAT_CONFIG__ = { defaultLocale: 'it' };
    localStorage.setItem('lang', JSON.stringify('en-US'));

    expect(detectInitialLanguage()).toBe('en');
  });

  it('ignores a blank default', () => {
    window.__LIBRECHAT_CONFIG__ = { defaultLocale: '  ' };
    setNavigatorLanguage('pt-BR');

    expect(detectInitialLanguage()).toBe('pt-BR');
  });
});

describe('the language atom the settings read', () => {
  /** The atom's default is read when its module loads, so each case loads it afresh. */
  const initialLanguage = async () => {
    jest.resetModules();
    const { snapshot_UNSTABLE } = await import('recoil');
    const { default: language } = await import('~/store/language');
    return snapshot_UNSTABLE().getLoadable(language.lang).contents;
  };

  beforeEach(() => {
    localStorage.clear();
    clearCookie();
    delete window.__LIBRECHAT_CONFIG__;
    setNavigatorLanguage('en-US');
  });

  it('starts from the deployment default for a person with no choice', async () => {
    window.__LIBRECHAT_CONFIG__ = { defaultLocale: 'it' };

    expect(await initialLanguage()).toBe('it');
  });

  it("starts from the person's own choice, over the deployment default", async () => {
    window.__LIBRECHAT_CONFIG__ = { defaultLocale: 'it' };
    document.cookie = 'lang=ja; path=/';

    expect(await initialLanguage()).toBe('ja');
  });
});
