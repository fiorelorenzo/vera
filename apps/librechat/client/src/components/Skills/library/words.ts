import type { TranslationKeys } from '~/hooks';
import type { Directory } from './directory';
import type { Actor, OriginKey, Origin, Reach } from './model';

type Localize = (key: TranslationKeys, options?: Record<string, string | number>) => string;

export const ORIGIN_TAG: Record<OriginKey, TranslationKeys> = {
  authored: 'com_skills_tag_authored',
  agent: 'com_skills_tag_agent',
  learned: 'com_skills_tag_learned',
  team: 'com_skills_tag_team',
  product: 'com_skills_tag_product',
  vendored: 'com_skills_tag_vendored',
};

/** The origin as the tag on a row says it: "Yours", "Learned from a chat", "External · cloudflare". */
export const originTag = (localize: Localize, origin: Origin): string =>
  localize(ORIGIN_TAG[origin.key], { source: origin.source ?? '' });

/**
 * Where a skill arrives, in words: "Voice Vera", "Machine agents · only on devbox", "Voices and machine agents". `voices` all of the tenant's
 * (or the `'all'` of a product skill) is "Voices" and a named few are named.
 */
export function reachWords(localize: Localize, reach: Reach, directory: Directory): string {
  const ids = reach.voices === 'all' ? [] : reach.voices;
  const everyVoice =
    reach.voices === 'all' ||
    (ids.length > 1 &&
      directory.voices.length > 1 &&
      directory.voices.every((voice) => ids.includes(voice.id)));
  const hasVoices = everyVoice || ids.length > 0;

  if (!hasVoices && !reach.agents) {
    return localize('com_skills_to_nobody');
  }
  const parts: string[] = [];
  if (everyVoice && reach.agents) {
    parts.push(localize('com_skills_to_voices_and_agents'));
  } else {
    if (everyVoice) {
      parts.push(localize('com_skills_to_voices_all'));
    } else if (ids.length === 1) {
      parts.push(localize('com_skills_to_voice_named', { names: directory.voiceName(ids[0]) }));
    } else if (ids.length > 1) {
      parts.push(
        localize('com_skills_to_voices_named', {
          names: ids.map((id) => directory.voiceName(id)).join(', '),
        }),
      );
    }
    if (reach.agents) {
      parts.push(localize('com_skills_to_agents'));
    }
  }
  if (reach.agents && reach.machines !== null) {
    parts.push(
      localize('com_skills_to_only_on', {
        // By name: an earlier id of a machine, gone from the list, reads as the name the connected one has.
        names: [...new Set(reach.machines.map((id) => directory.machineName(id)))].join(', '),
      }),
    );
  }
  return parts.join(' · ');
}

/** Who made a change, with its preposition: "by you", "by omp on devbox", "by an assignment", "from a chat", "by the team"; nothing when it is not known. */
export function byWords(localize: Localize, actor: Actor, directory: Directory): string {
  switch (actor.kind) {
    case 'person':
      return localize('com_skills_by_person');
    case 'agent': {
      const machine = actor.machine ? directory.machineName(actor.machine) : '';
      return actor.agent === 'unknown'
        ? localize('com_skills_by_agent_unknown', { machine })
        : localize('com_skills_by_agent', { agent: actor.agent, machine });
    }
    case 'run':
      return localize('com_skills_by_run');
    case 'learner':
      return localize('com_skills_by_learner');
    case 'team':
      return localize('com_skills_by_team');
    case 'cleanup':
      return localize('com_skills_by_cleanup');
    default:
      return '';
  }
}

const OP_WORDS: Record<string, TranslationKeys> = {
  create: 'com_skills_op_create',
  update: 'com_skills_op_update',
  edit: 'com_skills_op_update',
  audience: 'com_skills_op_audience',
  revert: 'com_skills_op_revert',
  delete: 'com_skills_op_delete',
  vendor: 'com_skills_op_vendor',
  'vendor-remove': 'com_skills_op_vendor',
  migrate: 'com_skills_op_migrate',
  rules: 'com_skills_op_rules',
  notes: 'com_skills_op_rules',
  propose: 'com_skills_op_propose',
  approve: 'com_skills_op_approve',
  refuse: 'com_skills_op_refuse',
};

/** What a commit did, in a word: "Written", "Changed", "Audience changed", "Undone". */
export const opWords = (localize: Localize, op: string | null): string =>
  localize(OP_WORDS[op ?? ''] ?? 'com_skills_op_update');
