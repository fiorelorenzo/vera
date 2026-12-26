import { useTranslation } from 'react-i18next';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import type { Directory } from './directory';
import { HISTORY_MAX, actorOf } from './model';
import type { HistoryEntry, Origin } from './model';
import { originTag } from './words';
import { formatAgo, formatDay } from '~/utils';

const WRITTEN: Record<string, TranslationKeys> = {
  person: 'com_skills_written_person',
  agent: 'com_skills_written_agent',
  agentUnknown: 'com_skills_written_agent_unknown',
  run: 'com_skills_written_run',
  learner: 'com_skills_written_learner',
  app: 'com_skills_written_app',
  team: 'com_skills_written_team',
  unknown: 'com_skills_written_unknown',
};
const CHANGED: Record<string, TranslationKeys> = {
  person: 'com_skills_changed_person',
  agent: 'com_skills_changed_agent',
  agentUnknown: 'com_skills_changed_agent_unknown',
  run: 'com_skills_changed_run',
  learner: 'com_skills_changed_learner',
  app: 'com_skills_changed_app',
  team: 'com_skills_changed_team',
  unknown: 'com_skills_changed_unknown',
};

/** An agent whose name is not known is said as such, never as an empty slot. */
const sentenceOf = (
  table: Record<string, TranslationKeys>,
  who: { kind: string; agent: string },
): TranslationKeys =>
  who.kind === 'agent' && who.agent === '' ? table.agentUnknown : table[who.kind];

/** What a sentence about a change names: what the actor is, the agent and its machine, or the voice of a chat. */
export function whoOf(entry: HistoryEntry, directory: Directory) {
  const actor = actorOf(entry.actor);
  /* An app outside Vera writes as an agent of no machine of the person's. */
  const outside = actor.kind === 'agent' && actor.machine === 'outside-app';
  return {
    kind: outside ? 'app' : actor.kind,
    agent: actor.kind === 'agent' && actor.agent !== 'unknown' ? actor.agent : '',
    machine: actor.kind === 'agent' && !outside ? directory.machineName(actor.machine) : '',
    voice: actor.kind === 'learner' ? directory.voiceName(actor.voice) : '',
  };
}

/**
 * The line under a skill's name: where it comes from, who wrote it and who changed it last. It is read from the library's history: a
 * skill's history shorter than the page's largest is the whole of it, so its oldest entry is its beginning; a longer one only says what
 * it can (who changed it last).
 */
export function Provenance({
  origin,
  entries,
  directory,
  updatedAt,
}: {
  origin: Origin;
  /** The skill's history, newest first; undefined while it is read or when it could not be. */
  entries: HistoryEntry[] | undefined;
  directory: Directory;
  updatedAt?: string | null;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const lang = i18n?.language ?? 'en';
  const parts: string[] = [originTag(localize, origin)];
  // The agent and machine in the sentences are named once the machines are known.
  if (!directory.ready) {
    return <p className="text-text-secondary text-xs">{parts[0]}</p>;
  }

  if (origin.key === 'product') {
    parts.push(localize('com_skills_line_product'));
  } else if (origin.key === 'team') {
    parts.push(localize('com_skills_line_team'));
  } else if (origin.key === 'vendored') {
    const refreshed = entries?.[0]?.at ?? updatedAt;
    parts.push(
      refreshed
        ? localize('com_skills_line_source_refreshed', {
            source: origin.source ?? '',
            when: formatAgo(refreshed, lang),
          })
        : localize('com_skills_line_source', { source: origin.source ?? '' }),
    );
  } else if (entries && entries.length > 0) {
    const first = entries[entries.length - 1];
    const last = entries[0];
    const whole = entries.length < HISTORY_MAX;
    if (whole && first.op === 'create') {
      const who = whoOf(first, directory);
      parts.push(localize(sentenceOf(WRITTEN, who), { ...who, date: formatDay(first.at, lang) }));
    } else if (whole && first.op === 'migrate') {
      parts.push(localize('com_skills_written_moved', { date: formatDay(first.at, lang) }));
    }
    if (last.commit !== first.commit || !whole) {
      const who = whoOf(last, directory);
      parts.push(localize(sentenceOf(CHANGED, who), { ...who, when: formatAgo(last.at, lang) }));
    }
  }
  return <p className="text-text-secondary text-xs">{parts.join(' · ')}</p>;
}
