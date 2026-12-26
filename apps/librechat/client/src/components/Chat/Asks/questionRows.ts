/**
 * TENANT-ONLY. A question as a row (`Initiative/types.ts`). One of Vera Code says what it is about, in the person's language from the
 * codes it carries; any other (a connected machine's, a key's) is its own words. Either way one action per answer, and what a run,
 * a tracker or a machine wrote is shown as it is, as plain text.
 */
import { useCallback, useRef } from 'react';
import { CircleHelp, CodeXml, KeyRound, ListChecks, Lock } from 'lucide-react';
import type { InitiativeRow, RowFact } from '../Initiative/types';
import type { AskAbout, GateAsk, GateChoice, PasswordAsk, TenantAsk } from '~/hooks/useTenantAsks';
import { leaseOption, leaseTitle, scopeText } from './LeaseFacts';
import { TenantAskError } from '~/hooks/useTenantAsks';
import { headline, under } from './headline';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { ERROR_KEY } from './askModel';

/** A line of text in answer to a question that offered no options (`question.mjs`). */
const MAX_ANSWER_TEXT = 2000;

type Localize = (key: TranslationKeys, options?: Record<string, string | number>) => string;

const TITLE_KEY: Record<Exclude<AskAbout['kind'], 'choice' | 'plan-question'>, TranslationKeys> = {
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
  recommended: 'com_ui_plan_recommended',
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

const AGAIN_CODES = ['conflict', 'checks', 'review', 'reply', 'changed', 'correction'] as const;

/** Why it is asked a second time, as the sentence of the open row and the few words of the closed line. */
function againOf(about: AskAbout, localize: Localize): { line: string; note: string } | null {
  const fact = about.facts.find((each) => each.type === 'again');
  const code = AGAIN_CODES.find((each) => each === fact?.code);
  if (fact == null || code == null) {
    return null;
  }
  const what = localize(`com_ui_question_again_${code}`, {
    0: String(fact.base ?? fact.words ?? ''),
  });
  return {
    line: fact.yes
      ? localize('com_ui_question_again_yes', { 0: what })
      : `${what.charAt(0).toUpperCase()}${what.slice(1)}.`,
    note: localize('com_ui_question_again_note', {
      0: localize(`com_ui_question_again_short_${code}`),
    }),
  };
}

/** The one thing about it worth reading before it is opened. */
function noteOf(about: AskAbout, localize: Localize): string | undefined {
  const has = (type: string) => about.facts.find((fact) => fact.type === type);
  const again = againOf(about, localize);
  if (again != null) {
    return again.note;
  }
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

/** The plan a question belongs to, and the chat that plan goes on in; null for any other question. */
export function planOf(ask: TenantAsk): { id: string; chat?: string } | null {
  if (!hasAbout(ask)) {
    return null;
  }
  const fact = ask.about.facts.find((each) => each.type === 'plan');
  return fact == null
    ? null
    : { id: String(fact.id), ...(fact.chat != null && { chat: String(fact.chat) }) };
}

/** Whether the question says a plan's proposal waits: it is read and approved as the plan's tree (`Plans/PlanTree`). */
export const isProposal = (ask: TenantAsk) =>
  hasAbout(ask) && ask.about.kind === 'plan' && planOf(ask) != null;

/** Whether the question is drawn with the plan of the chat `conversationId` (`Plans/PlanLine`), and so nowhere else in that chat. */
export function isOfThisChat(ask: TenantAsk, conversationId: string | null | undefined): boolean {
  const chat = planOf(ask)?.chat;
  return chat != null && chat === conversationId;
}

/** Whether Vera Code asked it: the service says so, and a question that says what it is about is one of its own, a plan's apart. */
export const isCode = (ask: TenantAsk) =>
  (hasAbout(ask) && planOf(ask) == null) || (ask.kind === 'gate' && ask.code === true);

type Answer = (gateId: string, choice: GateChoice) => Promise<void>;

/** Sends an answer, and says a refusal in the person's words. */
function sender(gateId: string, localize: Localize, answer: Answer) {
  return async (content: GateChoice['content']) => {
    try {
      await answer(gateId, { action: 'accept', content });
    } catch (error) {
      const code = error instanceof TenantAskError ? error.code : 'unreachable';
      throw new Error(localize(ERROR_KEY[code] ?? 'com_ui_ask_error_unreachable'));
    }
  };
}

/** A question that offered no options is answered with a line of text. */
function textAnswer(
  localize: Localize,
  send: (content: GateChoice['content']) => Promise<void>,
): InitiativeRow['actions'][number] {
  return {
    id: 'send',
    label: localize('com_ui_ask_gate_send'),
    text: { label: localize('com_ui_ask_gate_field'), required: true, maxLength: MAX_ANSWER_TEXT },
    run: ({ text }) => send({ answer: text ?? '' }),
  };
}

/** What the person may change before answering: every field the question starts with words for, but the answer and `words`. */
function draftOf(ask: GateAsk, words: string[] = []): InitiativeRow['draft'] {
  return Object.entries(ask.requestedSchema?.properties ?? {}).flatMap(([name, field]) =>
    name === 'answer' || words.includes(name) || field.default === undefined
      ? []
      : [{ name, label: field.title ?? name, value: field.default, maxLength: field.maxLength }],
  );
}

/** A question that ended without the person answering it here. */
function closedOf(ask: GateAsk, localize: Localize): Pick<InitiativeRow, 'closed'> {
  if (ask.status === 'answered') {
    return { closed: localize('com_ui_ask_answered_elsewhere') };
  }
  /** Withdrawn by whoever asked it, as when its run was stopped: nobody answered. */
  if (ask.status === 'cancelled') {
    return { closed: localize('com_ui_row_not_needed') };
  }
  return ask.status === 'pending' ? {} : { closed: localize('com_ui_ask_gate_expired') };
}

/** A plan's proposal, outside the places that draw its tree: the row goes to where it is. */
function rowOfProposal(ask: AboutAsk, localize: Localize): InitiativeRow {
  const chat = planOf(ask)?.chat;
  return {
    id: ask.id,
    kind: 'question',
    voice: localize('com_ui_plan_voice'),
    icon: ListChecks,
    title: localize('com_ui_plan_tree_row', { 0: ask.about.title }),
    state: 'waiting',
    facts: [],
    links: [],
    actions: [],
    opens: { to: chat == null ? '/approvals' : `/c/${chat}` },
    ...closedOf(ask, localize),
  };
}

export function rowOfAsk(ask: AboutAsk, localize: Localize, answer: Answer): InitiativeRow {
  if (isProposal(ask)) {
    return rowOfProposal(ask, localize);
  }
  const { about } = ask;
  const send = sender(ask.id, localize, answer);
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
  if (actions.length === 0) {
    actions.push(textAnswer(localize, send));
  }
  /* What a run asked, whole, with its context: the gate's words after the card they start with. `about` keeps only a cut of it. */
  const prefix = `${about.card}: `;
  let asked: string | null = null;
  if (about.kind === 'choice') {
    asked =
      about.card != null && ask.question.startsWith(prefix)
        ? ask.question.slice(prefix.length).trim()
        : (about.summary ?? about.title);
  }
  const words = asked == null ? null : wordsOf(asked, localize);
  let named: string | null = null;
  if (about.kind !== 'choice') {
    /** A plan's question is its own title. */
    named =
      about.kind === 'plan-question'
        ? about.title
        : localize(TITLE_KEY[about.kind], { 0: about.title });
  }
  const title = words?.title || headline(named ?? about.title);
  const summary = (
    asked != null
      ? [under(asked, title), about.title]
      : [
          under(named as string, title),
          [againOf(about, localize)?.line, about.summary].filter(Boolean).join(' '),
        ]
  )
    .filter(Boolean)
    .join('\n\n');
  const links = about.links.map((link) => ({
    label: localize(LINK_KEY[link.type]),
    url: link.url,
  }));
  links.push(...(words?.links.filter((link) => links.every((one) => one.url !== link.url)) ?? []));
  const note = [about.card, noteOf(about, localize)].filter(Boolean).join(' · ');
  const planned = planOf(ask) != null;
  return {
    id: ask.id,
    kind: 'question',
    voice: localize(planned ? 'com_ui_plan_voice' : 'com_ui_question_voice'),
    icon: planned ? ListChecks : CodeXml,
    title,
    ...(note !== '' && { note }),
    state: about.facts.some((fact) => fact.type === 'run-stopped') ? 'blocking' : 'waiting',
    ...(summary !== '' && { summary }),
    facts: about.facts.flatMap((fact) => factOf(fact, localize) ?? []),
    links,
    draft: draftOf(ask, wordFields),
    actions,
    opens: 'here',
    ...closedOf(ask, localize),
  };
}

const ADDRESS = /https?:\/\/[^\s<>"'`()[\]]+/g;
/** Punctuation that follows an address in a sentence and is no part of it. */
const AFTER_ADDRESS = /[.,;:!?]+$/;
const PULL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)(?=$|[/?#])/;

/**
 * The words a question is titled with, and the pull requests it names. No bare address is in the title: a pull request's reads as
 * its number, any other is left out. The row, once open, keeps the question whole.
 */
function wordsOf(question: string, localize: Localize) {
  const pulls = new Map<string, string>();
  const plain = question.replace(ADDRESS, (found) => {
    const url = found.replace(AFTER_ADDRESS, '');
    const pull = PULL.exec(url);
    if (pull != null) {
      pulls.set(url, localize('com_ui_question_link_pull', { 0: pull[1] }));
    }
    return (pull == null ? '' : `#${pull[1]}`) + found.slice(url.length);
  });
  const line =
    plain
      .split('\n')
      .map((each) =>
        each
          .replace(/<\s*>|\(\s*\)/g, '')
          .replace(/ +([.,;:!?])(?=\s|$)/g, '$1')
          .replace(/ {2,}/g, ' ')
          .trim(),
      )
      .find((each) => each !== '') ?? '';
  return {
    title: headline(line),
    links: Array.from(pulls, ([url, label]) => ({ url, label })),
  };
}

/** A question that says nothing about itself: its first sentence is the row, and the row opens to all of it and its options. */
function rowOfGate(ask: GateAsk, localize: Localize, answer: Answer): InitiativeRow {
  const send = sender(ask.id, localize, answer);
  const { lease } = ask;
  const options = ask.requestedSchema?.properties.answer?.enum ?? ask.options;
  const standing = options.includes('Allow for 30 days');
  const actions: InitiativeRow['actions'] = options.map((option) => ({
    id: option,
    label: lease ? leaseOption(option, localize) : option,
    ...(lease &&
      option === (standing ? 'Allow for 30 days' : 'Allow once') && {
        consequence: localize(
          standing ? 'com_ui_ask_lease_note_standing' : 'com_ui_ask_lease_note_once',
        ),
      }),
    run: ({ draft }) => send({ ...draft, answer: option }),
  }));
  if (actions.length === 0) {
    actions.push(textAnswer(localize, send));
  }
  const facts: RowFact[] = [];
  if (lease) {
    const scope = scopeText(lease.scope, localize);
    const shared = lease.class === 'shared' ? localize('com_access_class_shared') : null;
    facts.push({
      label: localize('com_ui_ask_lease_key'),
      value: [lease.secret, lease.type, shared].filter(Boolean).join(' · '),
    });
    if (scope != null) {
      facts.push({ label: localize('com_ui_ask_lease_for'), value: scope });
    }
    if (lease.asker) {
      facts.push({ label: localize('com_ui_ask_lease_asks'), value: lease.asker });
    }
  }
  const whole = ask.question.trim();
  /* A lease's question is said by its facts. */
  const words = lease
    ? { title: localize(leaseTitle), links: [] }
    : wordsOf(ask.question, localize);
  let voice = localize(ask.code ? 'com_ui_question_voice' : 'com_ui_waiting_vera');
  if (ask.from) {
    voice = localize('com_ui_ask_gate_from', { 0: ask.from });
  }
  let icon = ask.code ? CodeXml : CircleHelp;
  if (lease) {
    icon = KeyRound;
  }
  return {
    id: ask.id,
    kind: 'question',
    voice,
    icon,
    title: words.title || localize('com_ui_ask_gate_title'),
    /* A key's lease and a machine's question run against the asker's clock. */
    state: lease || ask.from ? 'blocking' : 'waiting',
    ...(!lease && words.title !== whole && { summary: under(whole, words.title) }),
    facts,
    links: words.links,
    draft: draftOf(ask),
    actions,
    opens: 'here',
    ...closedOf(ask, localize),
  };
}

/** A password request is typed where its browser is: the row opens the address its notification opens. */
export function rowOfPassword(
  ask: PasswordAsk,
  localize: Localize,
  browserPanel: boolean,
): InitiativeRow {
  const browser = browserPanel ? `browser=${encodeURIComponent(ask.profile)}&` : '';
  return {
    id: ask.id,
    kind: 'question',
    voice: localize('com_ui_waiting_vera'),
    icon: Lock,
    title: localize('com_ui_ask_password_title', { 0: ask.host }),
    note: ask.profile,
    state: 'blocking',
    facts: [],
    links: [],
    actions: [],
    opens: { to: `/c/new?${browser}ask=${encodeURIComponent(ask.id)}` },
  };
}

/**
 * The rows of every open question, whoever asked it: one on screen open stays until it has said what became of it. One already
 * closed is not drawn, unless it is `focusId`, the one a notification asked for.
 */
export function useQuestionRows(
  asks: TenantAsk[],
  answer: Answer,
  focusId: string | null = null,
): InitiativeRow[] {
  const localize = useLocalize();
  const seen = useRef(new Set<string>());
  const run = useCallback<Answer>((gateId, choice) => answer(gateId, choice), [answer]);
  return asks.flatMap((ask) => {
    if (ask.kind !== 'gate') {
      return [];
    }
    if (ask.status === 'pending' || ask.id === focusId) {
      seen.current.add(ask.id);
    }
    if (!seen.current.has(ask.id)) {
      return [];
    }
    return [hasAbout(ask) ? rowOfAsk(ask, localize, run) : rowOfGate(ask, localize, run)];
  });
}
