/**
 * TENANT-ONLY. A question of Vera Code as a row (`Initiative/types.ts`): what it is about, said in the person's language from the
 * codes it carries, and one action per answer. What a run or a tracker wrote is shown as it is, as plain text.
 */
import { useCallback, useRef } from 'react';
import { CodeXml } from 'lucide-react';
import type { InitiativeRow, RowFact } from '../Initiative/types';
import type { AskAbout, GateAsk, GateChoice, TenantAsk } from '~/hooks/useTenantAsks';
import { TenantAskError } from '~/hooks/useTenantAsks';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { ERROR_KEY } from './askModel';

/** A line of text in answer to a question that offered no options (`question.mjs`). */
const MAX_ANSWER_TEXT = 2000;

type Localize = (key: TranslationKeys, options?: Record<string, string | number>) => string;

const TITLE_KEY: Record<Exclude<AskAbout['kind'], 'choice'>, TranslationKeys> = {
  merge: 'com_ui_question_merge',
  workflows: 'com_ui_question_workflows',
  preview: 'com_ui_question_preview',
  release: 'com_ui_question_release',
  revert: 'com_ui_question_revert',
  round: 'com_ui_question_round',
  plan: 'com_ui_question_plan',
  finding: 'com_ui_question_finding',
};

const CONSEQUENCE_KEY: Record<string, TranslationKeys> = {
  merged: 'com_ui_question_then_merged',
  'merged-and-released': 'com_ui_question_then_merged_released',
  'left-open': 'com_ui_question_then_left_open',
  'new-round': 'com_ui_question_then_new_round',
  'preview-made': 'com_ui_question_then_preview_made',
  'no-preview': 'com_ui_question_then_no_preview',
  released: 'com_ui_question_then_released',
  'not-released': 'com_ui_question_then_not_released',
  reverted: 'com_ui_question_then_reverted',
  'revert-left-open': 'com_ui_question_then_revert_left_open',
  'cards-created': 'com_ui_question_then_cards_created',
  'nothing-created': 'com_ui_question_then_nothing_created',
  filed: 'com_ui_question_then_filed',
  discarded: 'com_ui_question_then_discarded',
};

const PREVIEW_KEY: Record<string, TranslationKeys> = {
  'pull-request': 'com_ui_question_preview_pull_request',
  'after-merge': 'com_ui_question_preview_after_merge',
  started: 'com_ui_question_preview_started',
  ready: 'com_ui_question_preview_ready',
  skipped: 'com_ui_question_preview_skipped',
};

const FINDING_KEY: Record<string, TranslationKeys> = {
  bug: 'com_ui_question_finding_bug',
  feature: 'com_ui_question_finding_feature',
  improvement: 'com_ui_question_finding_improvement',
  debt: 'com_ui_question_finding_debt',
  low: 'com_ui_question_severity_low',
  medium: 'com_ui_question_severity_medium',
  high: 'com_ui_question_severity_high',
  blocking: 'com_ui_question_severity_blocking',
};

const LINK_KEY: Record<AskAbout['links'][number]['type'], TranslationKeys> = {
  change: 'com_ui_question_link_change',
  card: 'com_ui_code_open_card',
  preview: 'com_ui_question_link_preview',
};

type Fact = AskAbout['facts'][number];

function factOf(fact: Fact, localize: Localize): RowFact | null {
  const word = (map: Record<string, TranslationKeys>, value: unknown) =>
    map[String(value)] != null ? localize(map[String(value)]) : String(value);
  const row = (label: TranslationKeys, value: string | string[]): RowFact => ({
    label: localize(label),
    value,
  });
  switch (fact.type) {
    case 'size':
      return row(
        'com_ui_question_fact_change',
        localize('com_ui_question_size', {
          count: Number(fact.files),
          additions: String(fact.additions),
          deletions: String(fact.deletions),
        }),
      );
    case 'checks':
      return row(
        'com_ui_question_fact_checks',
        Number(fact.failed) > 0
          ? localize('com_ui_question_checks_failed', {
              0: String(fact.failed),
              1: String(Number(fact.passed) + Number(fact.failed)),
            })
          : localize('com_ui_question_checks_passed'),
      );
    case 'base':
      return row('com_ui_question_fact_base', String(fact.branch));
    case 'preview':
      return row('com_ui_question_fact_preview', word(PREVIEW_KEY, fact.state));
    case 'workflows':
      return row('com_ui_question_fact_workflows', localize('com_ui_question_workflows_changed'));
    case 'review-standing':
      return row('com_ui_question_fact_review', localize('com_ui_question_review_standing'));
    case 'deploys-base':
      return row(
        'com_ui_question_fact_production',
        localize('com_ui_question_deploys', { 0: String(fact.branch), 1: String(fact.workflow) }),
      );
    case 'release-failed':
      return row('com_ui_question_fact_failed', String(fact.detail));
    case 'rounds':
      return row('com_ui_question_fact_rounds', String(fact.done));
    case 'reason':
      return row('com_ui_question_fact_reason', String(fact.text));
    case 'run-stopped':
      return row('com_ui_question_fact_work', localize('com_ui_question_stopped'));
    case 'finding':
      return row(
        'com_ui_question_fact_finding',
        `${word(FINDING_KEY, fact.kind)}, ${word(FINDING_KEY, fact.severity)}`,
      );
    case 'public':
      return row('com_ui_question_fact_visibility', localize('com_ui_question_public'));
    case 'cards':
      return row('com_ui_question_fact_cards', fact.titles as string[]);
    default:
      return null;
  }
}

/** The one thing about it worth reading before it is opened. */
function noteOf(about: AskAbout, localize: Localize): string | undefined {
  const has = (type: string) => about.facts.find((fact) => fact.type === type);
  if (has('run-stopped')) {
    return localize('com_ui_question_note_stopped');
  }
  if (has('release-failed')) {
    return localize('com_ui_question_note_release_failed');
  }
  if (has('preview')?.state === 'ready') {
    return localize('com_ui_question_preview_ready');
  }
  const checks = has('checks');
  if (checks != null && Number(checks.failed) === 0) {
    return localize('com_ui_question_note_checks');
  }
  return undefined;
}

export type AboutAsk = GateAsk & { about: AskAbout };

export const hasAbout = (ask: TenantAsk): ask is AboutAsk =>
  ask.kind === 'gate' && ask.about != null && ask.about.v === 1;

export function rowOfAsk(
  ask: AboutAsk,
  localize: Localize,
  answer: (gateId: string, choice: GateChoice) => Promise<void>,
): InitiativeRow {
  const { about } = ask;
  const send = async (content: GateChoice['content']) => {
    try {
      await answer(ask.id, { action: 'accept', content });
    } catch (error) {
      const code = error instanceof TenantAskError ? error.code : 'unreachable';
      throw new Error(localize(ERROR_KEY[code] ?? 'com_ui_ask_error_unreachable'));
    }
  };
  const wordFields = about.answers.flatMap((each) => (each.text ? [each.text.name] : []));
  const actions: InitiativeRow['actions'] = about.answers.map((each) => ({
    id: each.value,
    label: each.label,
    ...(each.consequence != null &&
      CONSEQUENCE_KEY[each.consequence] != null && {
        consequence: localize(CONSEQUENCE_KEY[each.consequence]),
      }),
    ...(each.text && { text: each.text }),
    run: ({ text, draft }) =>
      send({
        ...draft,
        answer: each.value,
        ...(each.text && text != null && { [each.text.name]: text }),
      }),
  }));
  /** A run's own question that offered no options is answered with a line of text. */
  if (actions.length === 0) {
    actions.push({
      id: 'send',
      label: localize('com_ui_ask_gate_send'),
      text: {
        label: localize('com_ui_ask_gate_field'),
        required: true,
        maxLength: MAX_ANSWER_TEXT,
      },
      run: ({ text }) => send({ answer: text ?? '' }),
    });
  }
  const question = about.kind === 'choice' ? (about.summary ?? about.title) : null;
  const note = [about.card, noteOf(about, localize)].filter(Boolean).join(' · ');
  return {
    id: ask.id,
    kind: 'question',
    voice: localize('com_ui_question_voice'),
    icon: CodeXml,
    title:
      about.kind === 'choice'
        ? (question as string)
        : localize(TITLE_KEY[about.kind], { 0: about.title }),
    ...(note !== '' && { note }),
    state: about.facts.some((fact) => fact.type === 'run-stopped') ? 'blocking' : 'waiting',
    summary: about.kind === 'choice' ? about.title : about.summary,
    facts: about.facts.flatMap((fact) => factOf(fact, localize) ?? []),
    links: about.links.map((link) => ({ label: localize(LINK_KEY[link.type]), url: link.url })),
    draft: Object.entries(ask.requestedSchema?.properties ?? {}).flatMap(([name, field]) =>
      name === 'answer' || wordFields.includes(name) || field.default === undefined
        ? []
        : [{ name, label: field.title ?? name, value: field.default, maxLength: field.maxLength }],
    ),
    actions,
    opens: 'here',
    ...(ask.status === 'answered' && { closed: localize('com_ui_ask_answered_elsewhere') }),
    ...((ask.status === 'expired' || ask.status === 'cancelled') && {
      closed: localize('com_ui_ask_gate_expired'),
    }),
  };
}

/**
 * The rows of the open questions that say what they are about. A question that was on screen open stays until its row has said
 * what became of it; one already closed when first seen is not drawn.
 */
export function useQuestionRows(
  asks: TenantAsk[],
  answer: (gateId: string, choice: GateChoice) => Promise<void>,
): InitiativeRow[] {
  const localize = useLocalize();
  const seen = useRef(new Set<string>());
  const run = useCallback((gateId: string, choice: GateChoice) => answer(gateId, choice), [answer]);
  return asks.filter(hasAbout).flatMap((ask) => {
    if (ask.status === 'pending') {
      seen.current.add(ask.id);
    }
    return seen.current.has(ask.id) ? [rowOfAsk(ask, localize, run)] : [];
  });
}
