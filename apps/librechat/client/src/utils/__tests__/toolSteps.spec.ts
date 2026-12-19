import english from '~/locales/en/translation.json';
import italian from '~/locales/it/translation.json';
import type { TranslationKeys } from '~/hooks';
import { toolStepLabel, toolStepSentence } from '../toolSteps';

const localize = (key: TranslationKeys) => (italian as Record<string, string>)[key] ?? key;
const localizeEn = (key: TranslationKeys) => (english as Record<string, string>)[key] ?? key;

describe('toolStepLabel', () => {
  it('reads a known verb and object in Italian on an Italian page', () => {
    expect(toolStepLabel('list_issues', localize, 'it')).toBe('Elenca issue');
    expect(toolStepLabel('search_gmail_messages', localize, 'it-IT')).toBe('Cerca messaggi Gmail');
    expect(toolStepLabel('get_file_contents', localize, 'it')).toBe('Leggi contenuto del file');
  });

  it('reads a name that is whole in the table', () => {
    expect(toolStepLabel('web_search', localize, 'it')).toBe('Ricerca sul web');
    expect(toolStepLabel('take_snapshot', localize, 'it')).toBe('Acquisisci la pagina');
  });

  it('leaves the connector words for a tool it does not know, never half translated', () => {
    expect(toolStepLabel('list_widgets', localize, 'it')).toBe('List widgets');
    expect(toolStepLabel('frobnicate', localize, 'it')).toBe('Frobnicate');
  });

  it('names the workspace tools by a sentence, with or without the server prefix', () => {
    expect(toolStepLabel('run', localize, 'it', 'workspace')).toBe(
      'Esegue uno script nello spazio di lavoro',
    );
    expect(toolStepLabel('workspace_read', localize, 'it')).toBe(
      'Legge un file dello spazio di lavoro',
    );
    expect(toolStepLabel('run', localizeEn, 'en', 'workspace')).toBe(
      'Runs a script in the workspace',
    );
  });

  it('does not take a `run` of another server for the workspace', () => {
    expect(toolStepSentence('run', localize, 'it', 'github')).toBeUndefined();
  });

  it('leaves an English page, and any other language, on the connector words', () => {
    expect(toolStepLabel('list_issues', localize, 'en')).toBe('List issues');
    expect(toolStepLabel('list_issues', localize, 'de')).toBe('List issues');
  });
});
