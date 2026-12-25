/**
 * TENANT-ONLY. The queue's page as data: which of the three groups a card is in, what its line says (the service's codes, in the person's
 * language; a code this page does not know reads as a neutral sentence), and what to read out when cards move.
 */
import type { CodeQueueView, QueueReason, QueuedCard, WorkingCard } from '~/hooks/useCodeQueue';
import type { TranslationKeys } from '~/hooks';
import { formatCalendarDay, formatWhen } from '~/utils';

export type Group = 'work' | 'next' | 'waiting';
export type AnyCard = QueuedCard | WorkingCard;
export type Groups = Record<Group, AnyCard[]>;

export const GROUPS: readonly Group[] = ['work', 'next', 'waiting'];

/** The codes that only say it is not the card's turn yet: with any other, something has to happen first. */
const PLACE_CODES = ['total-limit', 'project-limit', 'machine-full', 'machines-full'];

export const isWorking = (card: AnyCard): card is WorkingCard => 'stage' in card;

export function groupsOf({ queue, working }: CodeQueueView): Groups {
  const stuck = (card: QueuedCard) => card.reasons.some(({ code }) => !PLACE_CODES.includes(code));
  return {
    work: working.filter((card) => !card.gate),
    next: queue.filter((card) => !stuck(card)),
    waiting: [...working.filter((card) => card.gate), ...queue.filter(stuck)],
  };
}

/** `shown` with each card as it is now, every card where it was: none moves, none leaves, a new one waits. */
export function keepPlaces(shown: Groups, live: Groups): Groups {
  const keep = (group: Group) => {
    const now = new Map(live[group].map((card) => [card.key, card]));
    return shown[group].map((card) => now.get(card.key) ?? card);
  };
  return { work: keep('work'), next: keep('next'), waiting: keep('waiting') };
}

export const nameOf = (card: AnyCard) => card.title ?? card.card;

type Localize = (key: TranslationKeys, options?: Record<string, string | number>) => string;

export interface LineContext {
  localize: Localize;
  lang: string;
  /** The open questions that are the person's to answer. */
  asked: ReadonlySet<string>;
  /** The signed-in person, to say whose card another's is. */
  email?: string;
  /** The titles of the cards on the page by identifier, for what a card waits for. */
  titles: ReadonlyMap<string, string>;
}

const PRIORITY_KEYS: TranslationKeys[] = [
  'com_code_queue_priority_none',
  'com_code_queue_priority_urgent',
  'com_code_queue_priority_high',
  'com_code_queue_priority_medium',
  'com_code_queue_priority_low',
];

const STAGE_KEYS: Record<string, TranslationKeys> = {
  merge: 'com_code_queue_stage_merge',
  preview: 'com_code_queue_stage_preview',
  production: 'com_code_queue_stage_production',
  verify: 'com_code_queue_stage_verify',
  round: 'com_code_queue_stage_round',
};

const LACK_KEYS: Record<string, TranslationKeys> = {
  cannot: 'com_code_queue_lack_cannot',
  arch: 'com_code_queue_lack_arch',
  browser: 'com_code_queue_lack_browser',
  nested: 'com_code_queue_lack_nested',
  memory: 'com_code_queue_lack_memory',
};

function reasonText(card: QueuedCard, reason: QueueReason, context: LineContext): string {
  const { localize, lang, asked, titles } = context;
  const lacks = () =>
    (reason.lacks ?? [])
      .map(({ machine, what }) =>
        localize(LACK_KEYS[what] ?? 'com_code_queue_lack_unknown', { 0: machine }),
      )
      .join(', ');
  switch (reason.code) {
    case 'question':
      return localize(
        card.gate != null && asked.has(card.gate)
          ? 'com_code_queue_question_mine'
          : 'com_code_queue_question_any',
      );
    case 'unread':
      return localize('com_code_queue_wait_unread');
    case 'usage-limit':
      return localize('com_code_queue_wait_usage', { 0: formatWhen(reason.until, lang) });
    case 'blocked':
      return localize('com_code_queue_wait_blocked', {
        0: (reason.by ?? [])
          .map((identifier) => {
            const title = titles.get(identifier);
            return title == null ? identifier : `"${title}"`;
          })
          .join(', '),
      });
    case 'no-machine':
      return localize('com_code_queue_wait_no_machine');
    case 'unable':
      return localize('com_code_queue_wait_unable', { 0: lacks() });
    case 'pinned-unable':
      return localize('com_code_queue_wait_pinned', { 0: lacks() });
    case 'total-limit':
      return localize('com_code_queue_wait_place');
    case 'project-limit':
      return localize('com_code_queue_wait_project', { 0: card.project, 1: reason.limit ?? 1 });
    case 'machine-full':
      return localize('com_code_queue_wait_machine', { 0: reason.machine ?? '' });
    case 'machines-full':
      return localize('com_code_queue_wait_machines');
    default:
      return localize('com_code_queue_wait_unknown');
  }
}

/** Why a card holds its place in the order, then what keeps it from starting; the first of them also says that it is the next. */
function placeParts(card: QueuedCard, at: number, context: LineContext): string[] {
  const { localize, lang } = context;
  const parts = [
    card.first ? localize('com_code_queue_on_top') : '',
    localize(PRIORITY_KEYS[card.priority] ?? PRIORITY_KEYS[0]),
    card.raisedBy ? localize('com_code_queue_raised', { 0: card.raisedBy }) : '',
    card.due
      ? localize('com_code_queue_due', { 0: formatCalendarDay(card.due, lang, 'short') })
      : '',
  ];
  /* Every card waits for a free place when all are taken: it is said once, on the next. */
  const held = card.reasons.filter(({ code }) => code !== 'total-limit' || at === 0);
  if (at === 0 && held.length === 0) {
    parts.push(localize('com_code_queue_next_now'));
  }
  return [...parts, ...held.map((reason) => reasonText(card, reason, context))];
}

/** The line under a card's title, `at` being its place in its group. */
export function lineOf(card: AnyCard, group: Group, at: number, context: LineContext): string {
  const { localize, asked, email } = context;
  const parts = [card.card];
  if (isWorking(card)) {
    if (card.gate) {
      parts.push(
        localize(
          asked.has(card.gate) ? 'com_code_queue_question_mine' : 'com_code_queue_question_any',
        ),
      );
    }
    if (card.stage === 'running') {
      parts.push(
        card.gate ? '' : localize('com_code_queue_stage_running', { 0: card.machine ?? '' }),
      );
    } else {
      parts.push(localize(STAGE_KEYS[card.stage] ?? 'com_code_queue_stage_unknown'));
    }
  } else if (group === 'next') {
    parts.push(...placeParts(card, at, context));
  } else {
    parts.push(card.first ? localize('com_code_queue_on_top') : '');
    parts.push(
      ...card.reasons
        .filter(({ code }) => !PLACE_CODES.includes(code))
        .map((reason) => reasonText(card, reason, context)),
    );
  }
  if (card.taken === 'ready') {
    parts.push(localize('com_code_queue_taken_ready'));
  }
  if (email != null && card.person.toLowerCase() !== email.toLowerCase()) {
    parts.push(localize('com_code_queue_of_person', { 0: card.person }));
  }
  return parts.filter(Boolean).join(' · ');
}

/** What changed between two views of the queue, in sentences; null when no card moved, came or left. */
export function movesBetween(was: Groups, now: Groups, localize: Localize): string | null {
  const before = new Map(
    GROUPS.flatMap((group) => was[group].map((card) => [card.key, { group, card }] as const)),
  );
  const said: string[] = [];
  const say = (key: TranslationKeys, card: AnyCard) =>
    said.push(localize(key, { 0: nameOf(card) }));
  for (const group of GROUPS) {
    for (const card of now[group]) {
      const from = before.get(card.key)?.group;
      before.delete(card.key);
      if (from === group) {
        continue;
      }
      if (group === 'work') {
        say('com_code_queue_said_working', card);
      } else if (group === 'waiting') {
        say('com_code_queue_said_waiting', card);
      } else {
        say('com_code_queue_said_joined', card);
      }
    }
  }
  const [head] = now.next;
  if (head != null && was.next[0]?.key !== head.key && was.next.some((c) => c.key === head.key)) {
    say('com_code_queue_said_next', head);
  }
  for (const { card } of before.values()) {
    say('com_code_queue_said_left', card);
  }
  return said.length === 0 ? null : `${said.slice(0, 3).join('. ')}.`;
}
