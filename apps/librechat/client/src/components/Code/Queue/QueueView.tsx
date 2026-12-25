/**
 * TENANT-ONLY. Vera Code's queue as a page (docs/head/code-queue.md): what is in hand, what comes next and why, and what waits, with the
 * most cards at once on top. It follows the service by itself, and a card under the person's pointer or keyboard keeps its place until
 * they leave it.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FocusEvent, PointerEvent, RefObject } from 'react';
import { useRecoilValue } from 'recoil';
import { Button } from '@librechat/client';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { ChevronDown, CircleHelp, Clock, LoaderCircle, Minus, Pause, Plus } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { AnyCard, Group, Groups } from './model';
import type { InitiativeRow } from '~/components/Chat/Initiative/types';
import type { SettingsState } from '~/components/TenantSettings/types';
import type { CodeQueueView } from '~/hooks/useCodeQueue';
import { GROUPS, groupsOf, isWorking, keepPlaces, lineOf, movesBetween, nameOf } from './model';
import { problemText, useJob, useSaveChange } from '~/components/TenantSettings/useTenantSettings';
import { useQuestionRows } from '~/components/Chat/Asks/questionRows';
import { JobStatus } from '~/components/TenantSettings/JobStatus';
import { useCardLink, useCodeQueue } from '~/hooks/useCodeQueue';
import { useAuthContext, useLocalize } from '~/hooks';
import { useTenantAsks } from '~/hooks/useTenantAsks';
import Row from '~/components/Chat/Initiative/Row';
import { PageShell } from '~/components/PageShell';
import { Loading } from '~/components/Loading';
import type { TranslationKeys } from '~/hooks';
import { cn } from '~/utils';
import store from '~/store';

const MOST_AT_ONCE = 64;

const GROUP_KEYS: Record<Group, { title: TranslationKeys; none: TranslationKeys }> = {
  work: { title: 'com_code_queue_group_work', none: 'com_code_queue_none_work' },
  next: { title: 'com_code_queue_group_next', none: 'com_code_queue_none_next' },
  waiting: { title: 'com_code_queue_group_waiting', none: 'com_code_queue_none_waiting' },
};

const linkClasses =
  'text-text-primary rounded-sm text-sm font-medium underline underline-offset-4 focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none';
const frameClasses = 'border-border-medium overflow-hidden rounded-xl border';

/**
 * The groups as they are drawn: the live ones, except that while the pointer is over a card or the keyboard is on one every card keeps its
 * place. Focus that a click or a tap left behind holds nothing. `release` takes the live order at once, for a move the person asked for.
 */
function useStill(live: Groups | undefined, root: RefObject<HTMLElement>) {
  const [pointer, setPointer] = useState(false);
  const [focus, setFocus] = useState(false);
  const [, setReleased] = useState(0);
  const shown = useRef<Groups>();
  const onCard = (target: EventTarget | null) =>
    target instanceof Element && target.closest('[data-card]') != null;
  /* A card that left took the keyboard with it, and no blur says so: what has focus is asked. */
  const held =
    pointer ||
    (focus &&
      onCard(document.activeElement) &&
      document.activeElement?.matches(':focus-visible') === true);
  if (live != null) {
    shown.current = held && shown.current != null ? keepPlaces(shown.current, live) : live;
  }
  return {
    groups: live == null ? undefined : shown.current,
    release: () => {
      shown.current = undefined;
      setPointer(false);
      setReleased((n) => n + 1);
    },
    handlers: {
      onPointerOver: (event: PointerEvent) => setPointer(onCard(event.target)),
      onPointerLeave: () => setPointer(false),
      onPointerCancel: () => setPointer(false),
      onFocus: (event: FocusEvent) => setFocus(onCard(event.target)),
      onBlur: (event: FocusEvent) => {
        if (root.current?.contains(event.relatedTarget) !== true) {
          setFocus(false);
        }
      },
    },
  };
}

/** Cards that changed place slide from where they were, and new ones fade in; still where the person asked for less motion. */
function useMoves(root: RefObject<HTMLElement>, order: string) {
  const places = useRef(new Map<string, number>());
  const last = useRef('');
  useLayoutEffect(() => {
    const list = root.current;
    if (list == null) {
      return;
    }
    const moved =
      last.current !== '' &&
      last.current !== order &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches !== true;
    last.current = order;
    const top = list.getBoundingClientRect().top;
    const now = new Map<string, number>();
    for (const card of list.querySelectorAll<HTMLElement>('[data-card]')) {
      const key = card.dataset.card ?? '';
      const place = card.getBoundingClientRect().top - top;
      now.set(key, place);
      if (!moved) {
        continue;
      }
      const from = places.current.get(key);
      if (from != null && Math.abs(from - place) <= 1) {
        continue;
      }
      card.style.transition = 'none';
      if (from == null) {
        card.style.opacity = '0';
      } else {
        card.style.transform = `translateY(${from - place}px)`;
      }
      /* The starting point has to be laid out before the way back can be animated. */
      void card.offsetHeight;
      card.style.transition =
        'transform var(--motion-panel) var(--motion-panel-ease), opacity var(--motion-enter)';
      card.style.transform = '';
      card.style.opacity = '';
    }
    places.current = now;
  });
}

export default function QueueView() {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const { user } = useAuthContext();
  const { view, loading, failed, retry, putFirst } = useCodeQueue();
  const { asks, answered, answerGate } = useTenantAsks();
  const rows = useQuestionRows(asks, answerGate);
  const root = useRef<HTMLDivElement>(null);
  const live = useMemo(() => (view == null ? undefined : groupsOf(view)), [view]);
  const { groups, release, handlers } = useStill(live, root);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  /** The card the person just moved: the keyboard stays with it. */
  const follow = useRef<string | null>(null);
  const [said, setSaid] = useState('');
  const spoken = useRef<Groups>();

  const order =
    groups == null
      ? ''
      : GROUPS.map((group) => groups[group].map((card) => card.key).join()).join('|');
  useMoves(root, order);

  useEffect(() => {
    if (groups == null) {
      return;
    }
    const was = spoken.current;
    spoken.current = groups;
    const moves = was == null ? null : movesBetween(was, groups, localize);
    if (moves != null) {
      setSaid(moves);
    }
    /* `order` says when the cards moved; their words may change without a move. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order]);

  useLayoutEffect(() => {
    const key = follow.current;
    if (key == null || busy != null) {
      return;
    }
    follow.current = null;
    const card = [...(root.current?.querySelectorAll<HTMLElement>('[data-card]') ?? [])].find(
      (element) => element.dataset.card === key,
    );
    (
      card?.querySelector<HTMLElement>('[data-action]:not(:disabled)') ??
      card?.querySelector('button')
    )?.focus();
  });

  /* A question asked, answered or closed moves a card: the queue is read again without waiting for its turn. */
  const askState = asks.map((ask) => `${ask.id}:${ask.status}`).join();
  const askSeen = useRef(askState);
  useEffect(() => {
    if (askSeen.current !== askState) {
      askSeen.current = askState;
      /* A hidden tab asks nothing: it reads the queue when it is looked at again. */
      if (document.visibilityState !== 'hidden') {
        void retry();
      }
    }
  }, [askState, retry]);

  const asked = useMemo(
    () => new Set(asks.filter((ask) => ask.status === 'pending').map((ask) => ask.id)),
    [asks],
  );
  const titles = useMemo(
    () =>
      new Map(
        [...(view?.queue ?? []), ...(view?.working ?? [])].flatMap((card) =>
          card.title == null ? [] : [[card.card, card.title] as const],
        ),
      ),
    [view],
  );
  const context = { localize, lang, asked, email: user?.email, titles };

  /** `keyboard`: the button was pressed without a pointer, so focus is put back on it once it has been disabled and moved. */
  const move = async (card: AnyCard, keyboard: boolean) => {
    setBusy(card.key);
    setRefused(null);
    const after = await putFirst(card.key, !card.first);
    setBusy(null);
    if (keyboard) {
      follow.current = card.key;
    }
    if (after == null) {
      setRefused(card.key);
      /* Refused for a card that started meanwhile: the queue says where it is now. */
      void retry();
      return;
    }
    release();
  };

  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) {
        next.add(key);
      }
      return next;
    });

  const total = groups == null ? 0 : GROUPS.reduce((sum, group) => sum + groups[group].length, 0);

  return (
    <PageShell title={localize('com_code_queue_title')}>
      <p role="status" aria-live="polite" className="sr-only" data-testid="queue-said">
        {said}
      </p>
      {view != null && <AtOnce view={view} reread={retry} />}
      {failed && view != null && (
        <p className="text-text-secondary mb-4 text-sm" data-testid="queue-stale">
          {localize('com_code_queue_stale')}
        </p>
      )}
      {loading && <Loading label={localize('com_code_queue_loading')} />}
      {view == null && failed && (
        <Notice
          title={localize('com_code_queue_down_title')}
          text={localize('com_code_queue_down_text')}
        >
          <Button type="button" variant="outline" className="min-h-11" onClick={() => void retry()}>
            {localize('com_ui_retry')}
          </Button>
        </Notice>
      )}
      {groups != null && total === 0 && (
        <Notice
          title={localize('com_code_queue_empty_title')}
          text={localize('com_code_queue_empty_text')}
        />
      )}
      <div ref={root} {...handlers} className="flex flex-col gap-6">
        {groups != null &&
          total > 0 &&
          GROUPS.map((group) => (
            <QueueGroup
              key={group}
              title={localize(GROUP_KEYS[group].title)}
              count={
                group === 'work' && view?.atOnce.limit != null
                  ? localize('com_code_queue_places', {
                      0: view.atOnce.held,
                      1: view.atOnce.limit,
                    })
                  : undefined
              }
              none={localize(GROUP_KEYS[group].none)}
              empty={groups[group].length === 0}
            >
              {groups[group].map((card, at) => {
                const movable = !isWorking(card) && (card.first || (group === 'next' && at > 0));
                return (
                  <Card
                    key={card.key}
                    card={card}
                    group={group}
                    line={lineOf(card, group, at, context)}
                    open={open.has(card.key)}
                    onToggle={() => toggle(card.key)}
                    action={
                      movable
                        ? {
                            label: localize(
                              card.first ? 'com_code_queue_undo_first' : 'com_code_queue_do_first',
                            ),
                            busy: busy === card.key,
                            gone: live?.[group].some(({ key }) => key === card.key) !== true,
                            run: (keyboard: boolean) => void move(card, keyboard),
                          }
                        : undefined
                    }
                    refused={refused === card.key}
                    question={rows.find((row) => row.id === card.gate)}
                    asksKnown={answered}
                  />
                );
              })}
            </QueueGroup>
          ))}
      </div>
    </PageShell>
  );
}

function Notice({
  title,
  text,
  children,
}: {
  title: string;
  text: string;
  children?: React.ReactNode;
}) {
  return (
    <div className={cn(frameClasses, 'flex flex-col items-center gap-3 px-6 py-10 text-center')}>
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="text-text-secondary max-w-prose text-sm">{text}</p>
      {children}
    </div>
  );
}

function QueueGroup({
  title,
  count,
  none,
  empty,
  children,
}: {
  title: string;
  count?: string;
  none: string;
  empty: boolean;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <div className="mb-2 flex flex-wrap items-baseline gap-x-2">
        <h2 id={id} className="text-sm font-semibold">
          {title}
        </h2>
        {count != null && <span className="text-text-secondary text-xs">{count}</span>}
      </div>
      {empty ? (
        <p className="text-text-secondary text-sm">{none}</p>
      ) : (
        <ul aria-labelledby={id} className={cn(frameClasses, 'divide-border-medium divide-y')}>
          {children}
        </ul>
      )}
    </section>
  );
}

const ICONS: Record<Group, LucideIcon> = { work: LoaderCircle, next: Clock, waiting: Pause };

function Card({
  card,
  group,
  line,
  open,
  onToggle,
  action,
  refused,
  question,
  asksKnown,
}: {
  card: AnyCard;
  group: Group;
  line: string;
  open: boolean;
  onToggle: () => void;
  /** `gone`: the card has left this group while it kept its place: there is nothing to move. */
  action?: { label: string; busy: boolean; gone: boolean; run: (keyboard: boolean) => void };
  refused: boolean;
  question?: InitiativeRow;
  asksKnown: boolean;
}) {
  const localize = useLocalize();
  const bodyId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const Icon = card.gate ? CircleHelp : ICONS[group];
  const gone = action?.gone === true;
  /* A button that goes with the keyboard on it leaves the keyboard on its card. */
  useLayoutEffect(() => {
    if (gone && document.activeElement === button.current) {
      toggle.current?.focus();
    }
  }, [gone]);
  return (
    <li
      data-card={card.key}
      className="bg-presentation"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          onToggle();
          toggle.current?.focus();
        }
      }}
    >
      {/* On a phone the button goes under the words, which it would otherwise squeeze. */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:gap-2">
        <button
          ref={toggle}
          type="button"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          onClick={onToggle}
          className="hover:bg-surface-hover focus-visible:ring-ring-primary flex min-h-14 min-w-0 items-center gap-3 px-3 py-3 text-left focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset motion-safe:transition-colors sm:flex-1"
        >
          <Icon
            aria-hidden="true"
            className={cn(
              'size-5 shrink-0',
              group === 'work'
                ? 'text-status-success motion-safe:animate-spin'
                : 'text-text-secondary',
            )}
          />
          <span className="min-w-0 flex-1">
            <span className="text-text-primary block text-sm font-medium [overflow-wrap:anywhere]">
              {nameOf(card)}
            </span>
            <span className="text-text-secondary block text-xs [overflow-wrap:anywhere]">
              {line}
            </span>
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'text-text-secondary size-4 shrink-0 motion-safe:transition-transform',
              open && 'rotate-180',
            )}
          />
        </button>
        {action != null && (
          <Button
            ref={button}
            type="button"
            variant="secondary"
            size="sm"
            data-action=""
            aria-label={`${action.label}: ${nameOf(card)}`}
            disabled={action.busy || gone}
            onClick={(event) => action.run(event.detail === 0)}
            /* One that went keeps its room, so nothing under the pointer moves. */
            className={cn(
              'mb-3 ml-11 min-h-11 shrink-0 self-start sm:mr-3 sm:mb-0 sm:ml-0 sm:min-h-9 sm:self-center',
              gone && 'invisible',
            )}
          >
            {action.label}
          </Button>
        )}
      </div>
      {refused && (
        <p role="alert" className="text-status-error px-3 pb-3 text-sm">
          {localize('com_code_queue_move_failed')}
        </p>
      )}
      {open && (
        <div id={bodyId} className="pb-3">
          <Links card={card} />
          {card.gate != null && <Question row={question} known={asksKnown} />}
        </div>
      )}
    </li>
  );
}

/** The card in its tracker and its pull request. */
function Links({ card }: { card: AnyCard }) {
  const localize = useLocalize();
  const url = useCardLink(card.key, true);
  const links = [
    { label: localize('com_ui_code_open_card'), url },
    { label: localize('com_code_queue_link_pr'), url: card.pr },
  ].filter((link): link is { label: string; url: string } => Boolean(link.url));
  if (links.length === 0) {
    return url === undefined ? null : (
      <p className="text-text-secondary px-3 text-sm sm:pl-11">
        {localize('com_code_queue_no_links')}
      </p>
    );
  }
  return (
    <p className="flex flex-wrap gap-x-4 gap-y-2 px-3 py-1 sm:pl-11">
      {links.map((link) => (
        <a
          key={link.url}
          href={link.url}
          target="_blank"
          rel="noopener noreferrer"
          className={linkClasses}
        >
          {link.label}
        </a>
      ))}
    </p>
  );
}

/** The question a card waits on, answered here when it is the person's. */
function Question({ row, known }: { row?: InitiativeRow; known: boolean }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(true);
  if (row == null) {
    return (
      <p className="text-text-secondary px-3 pt-2 text-sm sm:pl-11">
        {localize(known ? 'com_code_queue_question_elsewhere' : 'com_code_queue_question_loading')}
      </p>
    );
  }
  return (
    <div className="border-border-medium mx-3 mt-2 overflow-hidden rounded-lg border sm:ml-11">
      <Row row={row} open={open} onOpenChange={setOpen} onSettled={() => {}} attended />
    </div>
  );
}

/** The most cards at once: changed here by who may write settings, through the same change Settings saves. */
function AtOnce({ view, reread }: { view: CodeQueueView; reread: () => Promise<unknown> }) {
  const localize = useLocalize();
  const labelId = useId();
  const save = useSaveChange();
  const [pending, setPending] = useState<number | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const job = useJob(jobId);
  const { limit } = view.atOnce;
  const status = job.data?.status;

  useEffect(() => {
    if (
      pending != null &&
      (limit === pending || status === 'failed' || status === 'needs-rebuild')
    ) {
      setPending(null);
    }
  }, [limit, pending, status]);
  /* Applied: the service says the number it now holds, which another change may have set since. */
  useEffect(() => {
    if (status === 'done') {
      void reread().finally(() => setPending(null));
    }
  }, [status, reread]);

  if (limit == null) {
    return null;
  }
  const value = pending ?? limit;

  const change = async (next: number) => {
    setPending(next);
    setProblem(null);
    try {
      const { revision } = await request.get<SettingsState>(
        `${apiBaseUrl()}/api/tenant/settings/state`,
      );
      const result = await save.mutateAsync({
        ops: [{ op: 'set', path: ['code', 'limits', 'atOnce'], value: next }],
        expectedRevision: revision,
      });
      setJobId(result.job?.id ?? null);
      if (result.job == null) {
        setPending(null);
      }
    } catch (error) {
      setPending(null);
      setProblem(problemText(error) || localize('com_code_queue_move_failed'));
    }
  };

  const step = (by: number, Icon: LucideIcon, label: TranslationKeys, off: boolean) => (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-11"
      aria-label={localize(label)}
      disabled={off || pending != null}
      onClick={() => void change(value + by)}
    >
      <Icon aria-hidden="true" className="size-4" />
    </Button>
  );

  return (
    <div className="mb-5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <span id={labelId} className="text-sm font-medium">
          {localize('com_code_queue_at_once')}
        </span>
        {view.canSetLimit ? (
          <div
            role="group"
            aria-labelledby={labelId}
            className="border-border-medium flex items-center overflow-hidden rounded-lg border"
          >
            {step(-1, Minus, 'com_code_queue_at_once_fewer', value <= 1)}
            <output
              className="min-w-10 text-center text-sm font-semibold tabular-nums"
              data-testid="queue-limit"
            >
              {value}
            </output>
            {step(1, Plus, 'com_code_queue_at_once_more', value >= MOST_AT_ONCE)}
          </div>
        ) : (
          <span className="text-sm font-semibold tabular-nums" data-testid="queue-limit">
            {value}
          </span>
        )}
      </div>
      {jobId != null && !(status === 'done' && pending == null) && (
        <div className="mt-2">
          <JobStatus id={jobId} onRetry={(next) => setJobId(next.id)} />
        </div>
      )}
      {problem != null && (
        <p role="alert" className="text-status-error mt-2 text-sm">
          {problem}
        </p>
      )}
    </div>
  );
}
