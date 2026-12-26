import type { TScheduleCadence } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

/**
 * The ready tasks a new schedule can start from (LOR-1437). Each fills the name, the words, the frequency and the time; the voice is the installation's
 * assistant voice (the start voice) and the zone, the project and everything else stay the person's. They name no client, no person and no tool: a
 * briefing says "the connected calendar and mail" and says so when there is none, and a check that has nothing to say answers with the notifier's quiet
 * marker (`Nothing to report` / `Niente da segnalare`, docs/develop/scheduling.md), which keeps the phone silent.
 */
export type ScheduleTemplate = {
  id: string;
  name: TranslationKeys;
  prompt: TranslationKeys;
  cadence: TScheduleCadence;
};

export const SCHEDULE_TEMPLATES: ScheduleTemplate[] = [
  {
    id: 'briefing',
    name: 'com_ui_schedule_tpl_briefing',
    prompt: 'com_ui_schedule_tpl_briefing_prompt',
    cadence: { frequency: 'weekdays', hour: 8, minute: 0 },
  },
  {
    id: 'evening',
    name: 'com_ui_schedule_tpl_evening',
    prompt: 'com_ui_schedule_tpl_evening_prompt',
    cadence: { frequency: 'weekdays', hour: 18, minute: 0 },
  },
  {
    id: 'tasks',
    name: 'com_ui_schedule_tpl_tasks',
    prompt: 'com_ui_schedule_tpl_tasks_prompt',
    cadence: { frequency: 'weekly', hour: 9, minute: 0, daysOfWeek: [1] },
  },
  {
    id: 'watch',
    name: 'com_ui_schedule_tpl_watch',
    prompt: 'com_ui_schedule_tpl_watch_prompt',
    cadence: { frequency: 'daily', hour: 9, minute: 0 },
  },
  {
    id: 'memory',
    name: 'com_ui_schedule_tpl_memory',
    prompt: 'com_ui_schedule_tpl_memory_prompt',
    cadence: { frequency: 'weekly', hour: 17, minute: 0, daysOfWeek: [5] },
  },
];
