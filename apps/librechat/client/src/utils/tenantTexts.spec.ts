import type { Agent, TModelSpec, TStartupConfig, TTenantTexts } from 'librechat-data-provider';
import { normalizeLocale, supportedLocales } from '~/locales/i18n';
import {
  localizeAgent,
  localizeSharedConfig,
  localizeStartupConfig,
  pickTenantText,
} from './tenantTexts';

const texts: TTenantTexts = {
  default: 'it',
  welcome: { it: 'Ciao, {{user.name}}', en: 'Hi, {{user.name}}' },
  footer: { it: 'Vera, assistente', en: 'Vera, assistant' },
  voices: {
    chat: {
      label: { it: 'Vera', en: 'Vera, in English' },
      description: { it: 'Agenda e memoria', en: 'Calendar and memory' },
    },
    seaview: { label: { it: 'Seaview', en: 'Seaview (work)' } },
  },
};

const spec = (name: string, label: string, agentId: string, description?: string): TModelSpec =>
  ({ name, label, description, preset: { endpoint: 'agents', agent_id: agentId } }) as TModelSpec;

const config = (overrides: Partial<TStartupConfig> = {}): TStartupConfig =>
  ({
    appTitle: 'Vera',
    interface: { customWelcome: 'Ciao, {{user.name}}' },
    customFooter: 'Vera, assistente',
    modelSpecs: {
      list: [
        spec('chat', 'Vera', 'agent_chat', 'Agenda e memoria'),
        spec('seaview', 'Seaview', 'agent_seaview', 'Lavoro'),
        spec('plain', 'Plain', 'agent_plain'),
      ],
    },
    tenantTexts: texts,
    ...overrides,
  }) as unknown as TStartupConfig;

const agent = (id: string, name: string, description: string): Agent =>
  ({ id, name, description, instructions: 'You are Vera.' }) as Agent;

describe('pickTenantText', () => {
  it('answers the language of a reader who reads another language than the default', () => {
    expect(pickTenantText(texts, texts.footer, 'en')).toBe('Vera, assistant');
  });

  it('reads a regional tag the way the head loads its translations', () => {
    expect(pickTenantText(texts, texts.footer, 'en-US')).toBe('Vera, assistant');
    expect(pickTenantText(texts, texts.footer, 'en_GB')).toBe('Vera, assistant');
  });

  it('leaves the head text for a reader of the default language, so a change made on the head stays', () => {
    for (const lang of ['it', 'it-IT', 'IT']) {
      expect(pickTenantText(texts, texts.footer, lang)).toBeUndefined();
    }
  });

  it('leaves the head text for a language the map lacks and for a reader with none resolved', () => {
    expect(pickTenantText(texts, texts.footer, 'de')).toBeUndefined();
    expect(pickTenantText(texts, texts.footer, 'fr-FR')).toBeUndefined();
    expect(pickTenantText(texts, texts.footer, undefined)).toBeUndefined();
  });

  it('answers nothing for a field the deployment gave in one language', () => {
    expect(pickTenantText(texts, undefined, 'en')).toBeUndefined();
  });

  it('answers nothing when the map has neither the language nor the default', () => {
    expect(pickTenantText(texts, { fr: 'Bonjour' }, 'en')).toBeUndefined();
  });

  it('reads the browser language for a person who picked Automatic, as the head does', () => {
    const languages = jest.spyOn(window.navigator, 'language', 'get');
    languages.mockReturnValue('en-GB');
    expect(pickTenantText(texts, texts.footer, 'auto')).toBe('Vera, assistant');
    languages.mockReturnValue('it-IT');
    expect(pickTenantText(texts, texts.footer, 'auto')).toBeUndefined();
    languages.mockRestore();
  });
});

describe('localizeStartupConfig', () => {
  it('shows an English reader the English welcome, footer and voices', () => {
    const localized = localizeStartupConfig(config(), 'en');

    expect(localized.interface?.customWelcome).toBe('Hi, {{user.name}}');
    expect(localized.customFooter).toBe('Vera, assistant');
    const [chat, seaview, plain] = localized.modelSpecs?.list ?? [];
    expect([chat.label, chat.description]).toEqual(['Vera, in English', 'Calendar and memory']);
    expect([seaview.label, seaview.description]).toEqual(['Seaview (work)', 'Lavoro']);
    expect([plain.label, plain.description]).toEqual(['Plain', undefined]);
  });

  it('leaves the default language reader with exactly the config the head served', () => {
    const served = config();
    expect(localizeStartupConfig(served, 'it')).toBe(served);
    expect(localizeStartupConfig(served, 'it-IT')).toBe(served);
    expect(localizeStartupConfig(served, 'de')).toBe(served);
  });

  it('never touches a deployment that gives one language', () => {
    const served = config({ tenantTexts: undefined });
    expect(localizeStartupConfig(served, 'en')).toBe(served);
  });

  it('does not invent a welcome or a footer the head did not serve', () => {
    const served = config({
      interface: {} as TStartupConfig['interface'],
      customFooter: undefined,
    });
    const localized = localizeStartupConfig(served, 'en');
    expect(localized.interface?.customWelcome).toBeUndefined();
    expect(localized.customFooter).toBeUndefined();
  });

  it('does not change the config it was given', () => {
    const served = config();
    const snapshot = JSON.stringify(served);
    localizeStartupConfig(served, 'en');
    expect(JSON.stringify(served)).toBe(snapshot);
  });
});

describe('localizeSharedConfig', () => {
  const shared = {
    appTitle: 'Vera',
    customFooter: 'Vera, assistente',
    tenantTexts: { default: 'it', footer: texts.footer },
  };

  it('answers the footer in the reader language', () => {
    expect(localizeSharedConfig(shared, 'en').customFooter).toBe('Vera, assistant');
    expect(localizeSharedConfig(shared, 'it')).toBe(shared);
  });

  it('is the same object for a deployment that gives one language', () => {
    const served = { appTitle: 'Vera', customFooter: 'Vera' };
    expect(localizeSharedConfig(served, 'en')).toBe(served);
  });
});

describe('localizeAgent', () => {
  it('reads the spec description the head cut down to this role, not the agent record that names every voice', () => {
    const served = config({
      tenantTexts: undefined,
      modelSpecs: { list: [spec('chat', 'Vera', 'agent_chat', 'Agenda e memoria.')] },
    } as Partial<TStartupConfig>);
    const record = agent('agent_chat', 'Vera', 'Agenda e memoria, e chiama Seaview o Vortex.');
    expect(localizeAgent(record, served, 'it').description).toBe('Agenda e memoria.');
  });

  it('names a voice in the reader language and keeps what the model is told', () => {
    const localized = localizeAgent(
      agent('agent_chat', 'Vera', 'Agenda e memoria'),
      config(),
      'en',
    );
    expect(localized.name).toBe('Vera, in English');
    expect(localized.description).toBe('Calendar and memory');
    expect(localized.instructions).toBe('You are Vera.');
  });

  it('matches the picker: the agent and its spec read the same in every language', () => {
    const served = config();
    for (const lang of ['it', 'en', 'de']) {
      const localizedConfig = localizeStartupConfig(served, lang);
      const [chat, seaview] = localizedConfig.modelSpecs?.list ?? [];
      expect(
        localizeAgent(agent('agent_chat', 'Vera', 'Agenda e memoria'), localizedConfig, lang).name,
      ).toBe(chat.label);
      expect(
        localizeAgent(agent('agent_seaview', 'Seaview', 'Lavoro'), localizedConfig, lang).name,
      ).toBe(seaview.label);
      expect(
        localizeAgent(agent('agent_chat', 'Vera', 'Agenda e memoria'), localizedConfig, lang)
          .description,
      ).toBe(chat.description);
    }
  });

  it('keeps the head text of a field the voice gave in one language', () => {
    const localized = localizeAgent(agent('agent_seaview', 'Seaview', 'Lavoro'), config(), 'en');
    expect(localized.name).toBe('Seaview (work)');
    expect(localized.description).toBe('Lavoro');
  });

  it('returns the same object for an agent that is not a voice, a default reader and a one-language deployment', () => {
    const other = agent('agent_mine', 'Mine', 'My own');
    expect(localizeAgent(other, config(), 'en')).toBe(other);
    const chat = agent('agent_chat', 'Vera', 'Agenda e memoria');
    expect(localizeAgent(chat, config(), 'it')).toBe(chat);
    expect(localizeAgent(chat, config({ tenantTexts: undefined }), 'en')).toBe(chat);
    expect(localizeAgent(chat, undefined, 'en')).toBe(chat);
  });
});
