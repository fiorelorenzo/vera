import fs from 'fs';
import path from 'path';
import { toastLine } from './inboxToast';

const load = (lang: string): Record<string, string> =>
  JSON.parse(fs.readFileSync(path.join(__dirname, '../locales', lang, 'translation.json'), 'utf8'));
const strings: Record<string, Record<string, string>> = { en: load('en'), it: load('it') };
const localizer =
  (lang: 'en' | 'it') =>
  (key: string, vars: Record<string, string | number> = {}) =>
    (strings[lang][key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name) => String(vars[name] ?? ''));
const localize = localizer('it') as Parameters<typeof toastLine>[1];

const event = (over: Partial<Parameters<typeof toastLine>[0]> = {}) => ({
  title: 'Revisione di maggio',
  text: 'unused',
  preview: 'Handoff su `main` chiuso: tutto a posto',
  ...over,
});

describe('toastLine', () => {
  it('names the conversation instead of the sender and drops the markup', () => {
    expect(toastLine(event(), localize)).toBe(
      'Nuovo messaggio in «Revisione di maggio»: Handoff su main chiuso: tutto a posto',
    );
  });

  it('is localized', () => {
    expect(toastLine(event(), localizer('en') as Parameters<typeof toastLine>[1])).toBe(
      'New message in “Revisione di maggio”: Handoff su main chiuso: tutto a posto',
    );
  });

  it('still reads without a title', () => {
    expect(toastLine(event({ title: null }), localize)).toBe(
      'Nuovo messaggio: Handoff su main chiuso: tutto a posto',
    );
    expect(toastLine(event({ title: '  ' }), localize)).toBe(
      'Nuovo messaggio: Handoff su main chiuso: tutto a posto',
    );
  });

  it('strips emphasis, links, headings and fences from the preview', () => {
    const text =
      '## Fatto\n**Pronto** il [rapporto](https://example.com/r) con _calma_ e ~~errori~~\n```js\ncode()\n```';
    expect(toastLine(event({ preview: undefined, text }), localize)).toBe(
      'Nuovo messaggio in «Revisione di maggio»: Fatto · Pronto il rapporto con calma e errori · code() ·',
    );
  });

  it('turns list lines into separators and keeps snake_case words', () => {
    const text = 'Aperti:\n• due_pr\n- tre';
    expect(toastLine(event({ preview: text }), localize)).toBe(
      'Nuovo messaggio in «Revisione di maggio»: Aperti: · due_pr · tre',
    );
  });

  it('cuts a long preview at a word', () => {
    const preview = 'parola '.repeat(40).trim();
    const line = toastLine(event({ preview }), localize);
    expect(line.endsWith('…')).toBe(true);
    expect(line.length).toBeLessThanOrEqual(
      'Nuovo messaggio in «Revisione di maggio»: '.length + 140,
    );
    expect(line).not.toMatch(/parol…$/);
  });

  it('shows no sender id or backticks', () => {
    const line = toastLine(event({ preview: 'handoff: `x`' }), localize);
    expect(line).not.toContain('`');
  });
});
