import { isCronCadence } from 'librechat-data-provider';
import en from '~/locales/en/translation.json';
import italian from '~/locales/it/translation.json';
import { SCHEDULE_TEMPLATES } from '../templates';

const LOCALES = { en: en as Record<string, string>, it: italian as Record<string, string> };
/** `chatStrings(locale).routine.quiet` in src/render/chat-strings.mjs: the first line of an answer that makes the routine notifier stay silent. */
const QUIET = { en: 'Nothing to report', it: 'Niente da segnalare' } as const;

describe('the ready tasks of a new schedule', () => {
  it.each(Object.entries(LOCALES))('say their name and their words in %s', (_lang, strings) => {
    for (const template of SCHEDULE_TEMPLATES) {
      expect(strings[template.name]).toBeTruthy();
      expect(strings[template.prompt]).toBeTruthy();
    }
  });

  it('run on a cadence the schedule form accepts, with at least one day when weekly', () => {
    for (const { cadence } of SCHEDULE_TEMPLATES) {
      expect(isCronCadence(cadence)).toBe(false);
      if (cadence.frequency === 'weekly') {
        expect(cadence.daysOfWeek?.length).toBeGreaterThan(0);
      }
    }
  });

  it.each(['en', 'it'] as const)(
    'ask a check to answer with the notifier’s quiet marker in %s, alone on its line',
    (lang) => {
      for (const id of ['evening', 'watch']) {
        const template = SCHEDULE_TEMPLATES.find((t) => t.id === id)!;
        const lines = LOCALES[lang][template.prompt].split('\n');
        expect(lines.some((line) => line.endsWith(`: ${QUIET[lang]}`))).toBe(true);
      }
    },
  );
});
