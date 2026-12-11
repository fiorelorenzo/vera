import { refusalText } from '../repos/refusal';
import type { Repo } from '../useRepos';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const italian = require('~/locales/it/translation.json') as Record<string, string>;
const localize = (key: string, values?: Record<string, string>) =>
  (italian[key] ?? key).replace(
    /\{\{(\w+)\}\}/g,
    (_m: string, name: string) => values?.[name] ?? '',
  );

const INSTALL = 'https://github.com/apps/seaview-assistant/installations/new';
const row = (code: Repo['use']['code']): Pick<Repo, 'url' | 'use'> => ({
  url: 'https://github.com/Seaview/api.git',
  use: { allowed: false, code, message: 'The GitHub app is not installed on Seaview/api.' },
});

describe('the refusal under a repository, in the language of the page', () => {
  it('words "not installed" in Italian from the code, the repository and the install link, not from the service English', () => {
    const text = refusalText(row('not_installed'), INSTALL, localize as never);
    expect(text).toBe(
      `L'app GitHub non è installata su Seaview/api. Chiedi a un proprietario di Seaview di installarla (${INSTALL}), poi riprova.`,
    );
  });

  it('words a read-only repository with the link only where the app is on its own host, and says nothing for an allowed one', () => {
    expect(refusalText(row('read_only'), INSTALL, localize as never)).toContain(INSTALL);
    expect(
      refusalText(
        row('read_only'),
        'https://ghe.example.com/apps/x/installations/new',
        localize as never,
      ),
    ).not.toContain('https://');
    expect(refusalText(row('read_only'), null, localize as never)).toContain(
      "un amministratore crea l'app",
    );
    expect(
      refusalText(
        { ...row('no_push'), use: { allowed: true, code: 'ok', message: '' } },
        INSTALL,
        localize as never,
      ),
    ).toBeNull();
  });
});
