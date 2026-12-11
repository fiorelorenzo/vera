import { hueName, parseUsedBy, readableName, serverTitle, serverTitleOf } from '../labels';

describe('machine names as words', () => {
  it('turns a code into capitalised words, keeping acronyms', () => {
    expect(readableName('linear-seaview')).toBe('Linear Seaview');
    expect(readableName('initech')).toBe('Initech');
    expect(readableName('LINEAR_SEAVIEW_API_KEY')).toBe('Linear Seaview API Key');
    expect(readableName('team-hub')).toBe('Team Hub');
    expect(readableName('constructor')).toBe('Constructor');
    expect(readableName('')).toBe('');
  });

  it("shows a connector by its title in the reader's language, else a readable form of its name, never the bare name", () => {
    expect(serverTitle({ name: 'crm', title: { en: 'Sales CRM', it: 'CRM vendite' } }, 'it')).toBe(
      'CRM vendite',
    );
    expect(serverTitle({ name: 'dbhub-homebase' }, 'en')).toBe('Dbhub Homebase');
    expect(serverTitleOf([{ name: 'crm', title: 'Sales' }], 'crm', 'en')).toBe('Sales');
    expect(serverTitleOf([], 'stripe-production', 'en')).toBe('Stripe Production');
    expect(hueName('harbor')).toBe('Harbor');
  });

  it('reads what the service says a credential is used by', () => {
    expect(parseUsedBy('server linear-x')).toEqual({ kind: 'server', name: 'linear-x' });
    expect(parseUsedBy('sign-in')).toEqual({ kind: 'signin' });
    expect(parseUsedBy('notifications')).toEqual({ kind: 'notifications' });
    expect(parseUsedBy('features.x')).toEqual({ kind: 'other', text: 'features.x' });
  });
});
