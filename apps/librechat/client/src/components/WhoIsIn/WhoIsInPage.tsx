/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Who is in".
 *
 * A person's page of what can enter from outside: the functions they opened, and everything that is in, by kind, each closed in one
 * press or all together.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, ClaudeIcon, OpenAIMinimalIcon, Switch } from '@librechat/client';
import { KeyRound, Laptop, Link2, UserRound } from 'lucide-react';
import {
  AreaIntro,
  AreaLoading,
  Block,
  Callout,
  CopyLink,
  SELECT,
  StepDialog,
  card,
} from '~/components/TenantSettings/ui';
import type { Entry, EntryKind, Level, OutsideFunction } from './model';
import type { TranslationKeys } from '~/hooks';
import type { SourceName } from './api';
import {
  useChooseLevel,
  useCloseAll,
  useCloseOne,
  useFunctions,
  useLinkExpiry,
  useMemories,
  useWhoIsIn,
} from './api';
import { addsWriting, choosable, entriesOf, isOpen, isTool } from './model';
import { formatDay, formatWhen } from '~/utils';
import useLang from '~/hooks/useLang';
import { useLocalize } from '~/hooks';

const KINDS: EntryKind[] = ['app', 'key', 'machine', 'chat', 'page', 'guest'];

const KIND_TITLE: Record<EntryKind, TranslationKeys> = {
  app: 'com_who_kind_app',
  key: 'com_who_kind_key',
  machine: 'com_who_kind_machine',
  chat: 'com_who_kind_chat',
  page: 'com_who_kind_page',
  guest: 'com_who_kind_guest',
};

/** What one press does to each kind, said before closing them all. */
const CLOSING: Record<EntryKind, TranslationKeys> = {
  app: 'com_who_closing_app',
  key: 'com_who_closing_key',
  machine: 'com_who_closing_machine',
  chat: 'com_who_closing_chat',
  page: 'com_who_closing_page',
  guest: 'com_who_closing_guest',
};

const UNREAD: Record<SourceName, TranslationKeys> = {
  apps: 'com_who_kind_app',
  keys: 'com_who_kind_key',
  machines: 'com_who_kind_machine',
  chats: 'com_who_kind_chat',
  artifacts: 'com_who_kind_page',
  guests: 'com_who_kind_guest',
};

const ENDED: Record<string, TranslationKeys> = {
  closed: 'com_who_ended_closed',
  expired: 'com_who_ended_expired',
  app: 'com_who_ended_app',
  rules: 'com_who_ended_rules',
  endless: 'com_who_ended_endless',
  not_allowed: 'com_who_ended_not_allowed',
};

const FUNCTION_NAME = {
  memory: 'com_outside_function_memory',
  skills: 'com_outside_function_skills',
  projects: 'com_outside_function_projects',
} as const;

const LEVEL_NAME: Record<Level, TranslationKeys> = {
  closed: 'com_who_level_closed',
  read: 'com_who_level_read',
  write: 'com_who_level_write',
  send: 'com_who_level_send',
  open: 'com_who_level_open',
};

const HEADERS: TranslationKeys[] = [
  'com_who_col_name',
  'com_who_col_reach',
  'com_who_col_last',
  'com_who_col_ends',
];

const NAMED_KINDS = new Set(['memory', 'skills', 'projects', 'connector', 'voice']);

const COLUMNS =
  'md:grid md:grid-cols-[minmax(0,1.5fr)_minmax(0,1.5fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_10rem] md:items-center md:gap-4';

const openingTitle = (level: Level) => {
  if (level === 'write') {
    return 'com_who_opening_title_write';
  }
  return level === 'send' ? 'com_who_opening_title_send' : 'com_who_opening_title';
};

function Mark({ entry }: { entry: Entry }) {
  const box =
    'border-border-light flex size-7 shrink-0 items-center justify-center rounded-lg border text-xs font-semibold';
  const Icon = { key: KeyRound, machine: Laptop, chat: Link2, page: Link2, guest: UserRound };
  if (entry.kind !== 'app') {
    const Glyph = Icon[entry.kind];
    return (
      <span className={box} aria-hidden="true">
        <Glyph className="size-4" />
      </span>
    );
  }
  let mark: React.ReactNode = entry.name.slice(0, 1).toUpperCase();
  if (entry.known && entry.publisher === 'claude.ai') {
    mark = <ClaudeIcon className="size-4" />;
  } else if (entry.known && entry.publisher === 'chatgpt.com') {
    mark = <OpenAIMinimalIcon className="size-4" />;
  }
  return (
    <span className={box} aria-hidden="true">
      {mark}
    </span>
  );
}

function Cell({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div role="cell" className="mt-1 grid grid-cols-[7rem_minmax(0,1fr)] gap-2 md:mt-0 md:block">
      <span className="text-text-secondary text-xs md:hidden">{label}</span>
      <span className="min-w-0 text-sm break-words">{children}</span>
    </div>
  );
}

export default function WhoIsInPage() {
  const localize = useLocalize();
  const lang = useLang();
  const list = useWhoIsIn();
  const functions = useFunctions();
  const choose = useChooseLevel();
  const closeOne = useCloseOne();
  const closeAll = useCloseAll();
  const expiry = useLinkExpiry();
  const [opening, setOpening] = useState<{ fn: OutsideFunction; level: Level } | null>(null);
  const [closingAll, setClosingAll] = useState(false);
  const [linking, setLinking] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const memories = useMemories();
  const [forgetting, setForgetting] = useState<Entry | null>(null);
  const [done, setDone] = useState<{ closed: Entry[]; failed: string[]; unread: string[] } | null>(
    null,
  );

  if (list.isLoading || functions.isLoading) {
    return <AreaLoading />;
  }
  if (!list.data) {
    return <Callout tone="error">{localize('com_who_failed')}</Callout>;
  }

  const { sources, unread } = list.data;
  const entries = entriesOf(sources);
  const open = entries.filter(isOpen);
  const ended = entries.filter((each) => !isOpen(each));
  const apps = open.filter((each) => each.kind === 'app');
  const mayLetIn = functions.data != null;
  /* A kind this page does not know is left out, as is one nothing is served for. */
  const offered = (functions.data ?? []).filter(
    (fn) => NAMED_KINDS.has(fn.kind) && (fn.served?.length ?? 0) > 0,
  );
  const nameOf = (fn: OutsideFunction) => {
    if (fn.kind === 'voice') {
      return localize('com_outside_function_voice', { name: fn.name ?? '' });
    }
    return fn.kind === 'memory' || fn.kind === 'skills' || fn.kind === 'projects'
      ? localize(FUNCTION_NAME[fn.kind])
      : (fn.name ?? '');
  };
  const opened = offered.filter((fn) => fn.level !== 'closed' && fn.most !== 'closed');
  /* Apps reach the functions and ask the voices; a program key only asks the voices. */
  const reached = opened
    .filter((fn) => fn.kind !== 'voice')
    .map(nameOf)
    .join(', ');
  const changed = opened
    .filter((fn) => fn.level === 'write' || fn.level === 'send')
    .map(nameOf)
    .join(', ');
  const asked = opened
    .filter((fn) => fn.kind === 'voice')
    .map((fn) => fn.name ?? '')
    .join(', ');
  const day = (value: string) => formatDay(value, lang, { year: 'always' });

  const busy = closeOne.isLoading || closeAll.isLoading;
  const kindNames = (names: SourceName[]) => names.map((name) => localize(UNREAD[name]));

  const shut = (target: Entry, remove: boolean) => {
    setDone(null);
    setForgetting(null);
    closeOne.mutate(target, {
      onSuccess: (gone) => {
        setDone({
          closed: gone ? [target] : [],
          failed: gone ? [] : [target.name],
          unread: [],
        });
        if (gone && remove) {
          memories.mutate({ id: target.id, remove });
        }
      },
    });
  };

  /* An app that saved something into memory is closed only after its person said what happens to that. */
  const close = (target: Entry) => {
    const held = target.memories;
    if ((held?.saved ?? 0) > 0 || held?.saving || held?.paused) {
      setForgetting(target);
      return;
    }
    shut(target, false);
  };

  const closeEvery = () => {
    setDone(null);
    closeAll.mutate(undefined, {
      onSuccess: (result) => {
        setClosingAll(false);
        const names = result.failed.map((each) => each.name);
        if (result.pairingFailed) {
          names.push(localize('com_who_pairing'));
        }
        if (result.appsFailed && !result.failed.some((each) => each.kind === 'app')) {
          names.push(localize(KIND_TITLE.app));
        }
        setDone({ closed: result.closed, failed: names, unread: kindNames(result.unread) });
      },
    });
  };

  const forgetText = (target: Entry) => {
    if (target.memories?.paused) {
      return localize('com_who_forget_paused');
    }
    const count = target.memories?.saved ?? 0;
    return count > 0
      ? localize('com_who_forget_text', { count })
      : localize('com_who_forget_saving');
  };

  const setLevel = (fn: OutsideFunction, level: Level) => {
    /* Turning on write or send is confirmed whoever is in: what follows is done without asking. */
    if (
      addsWriting(fn.level, level) ||
      (level !== 'closed' && fn.level === 'closed' && (apps.length > 0 || unread.includes('apps')))
    ) {
      setOpening({ fn, level });
      return;
    }
    choose.mutate({ id: fn.id, level });
  };

  const reachOf = (each: Entry) => {
    if (each.kind === 'app' && functions.isError) {
      return localize('com_who_not_tracked');
    }
    if (each.kind === 'app') {
      if (!reached) {
        return asked
          ? localize('com_who_reach_key', { names: asked })
          : localize('com_who_reach_nothing');
      }
      const uses = changed
        ? localize('com_who_reach_app_writes', { names: reached, changed })
        : localize('com_who_reach_app', { names: reached });
      return asked ? `${uses}. ${localize('com_who_reach_key', { names: asked })}` : uses;
    }
    if (each.kind === 'key') {
      if (functions.isError) {
        return localize('com_who_not_tracked');
      }
      return asked
        ? localize('com_who_reach_key', { names: asked })
        : localize('com_who_reach_key_nothing');
    }
    if (each.kind === 'chat') {
      return localize(each.anyone ? 'com_who_reach_chat_anyone' : 'com_who_reach_chat');
    }
    const words: Record<'machine' | 'page' | 'guest', TranslationKeys> = {
      machine: 'com_who_reach_machine',
      page: 'com_who_reach_page',
      guest: 'com_who_reach_guest',
    };
    return localize(words[each.kind]);
  };

  const lastUse = (each: Entry) => {
    if (each.lastUsed === undefined) {
      return localize('com_who_not_tracked');
    }
    return each.lastUsed === null
      ? localize('com_who_never_used')
      : formatWhen(each.lastUsed, lang);
  };

  const row = (each: Entry) => (
    <li
      key={`${each.kind}-${each.id}`}
      role="row"
      data-testid={`who-${each.kind}-${each.id}`}
      className={`py-3 ${COLUMNS}`}
    >
      <div role="cell" className="flex min-w-0 items-center gap-2.5">
        <Mark entry={each} />
        <span className="min-w-0">
          <span className="block text-sm font-medium break-words">{each.name}</span>
          <span className="text-text-secondary block text-xs break-words">
            {[
              each.publisher,
              each.old ? localize('com_who_key_old') : null,
              each.since ? localize('com_who_since', { date: day(each.since) }) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </span>
      </div>
      <Cell label={localize('com_who_col_reach')}>{reachOf(each)}</Cell>
      <Cell label={localize('com_who_col_last')}>{lastUse(each)}</Cell>
      <Cell label={localize('com_who_col_ends')}>
        {each.ends ? day(each.ends) : localize('com_who_no_end')}
      </Cell>
      <div role="cell" className="mt-2 flex justify-end gap-2 md:mt-0">
        {each.kind === 'chat' || each.kind === 'page' ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11 md:min-h-9"
            aria-label={localize('com_who_expiry_of', { name: each.name })}
            onClick={() => setLinking(each.id)}
          >
            {localize('com_who_expiry')}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          className="min-h-11 md:min-h-9"
          aria-label={localize('com_who_close_of', { name: each.name })}
          disabled={busy}
          onClick={() => close(each)}
        >
          {localize('com_who_close')}
        </Button>
      </div>
    </li>
  );

  const group = (kind: EntryKind) => {
    const rows = open.filter((each) => each.kind === kind);
    if (rows.length === 0) {
      return null;
    }
    return (
      <div key={kind} className="mt-4 first:mt-0">
        <h4 className="text-sm font-semibold">{localize(KIND_TITLE[kind])}</h4>
        <ul role="table" aria-label={localize(KIND_TITLE[kind])} className={`${card} mt-1.5`}>
          <li role="row" className={`text-text-secondary hidden py-2 text-xs ${COLUMNS}`}>
            {HEADERS.map((header) => (
              <span key={header} role="columnheader">
                {localize(header)}
              </span>
            ))}
            <span role="columnheader">
              <span className="sr-only">{localize('com_who_col_actions')}</span>
            </span>
          </li>
          {rows.map(row)}
        </ul>
      </div>
    );
  };

  const linked = open.find((each) => each.id === linking);

  return (
    <div>
      <AreaIntro title={localize('com_who_title')} text={localize('com_who_text')} />
      {unread.length > 0 ? (
        <Callout tone="warn" role="alert" className="mb-4">
          {localize('com_who_unread', {
            kinds: unread.map((name) => localize(UNREAD[name])).join(', '),
          })}
        </Callout>
      ) : null}
      {done && (done.failed.length > 0 || done.unread.length > 0) ? (
        <Callout tone="error" className="mb-4">
          {done.failed.length > 0
            ? localize('com_who_close_failed', { names: done.failed.join(', ') })
            : null}{' '}
          {done.unread.length > 0
            ? localize('com_who_unread_close', { kinds: done.unread.join(', ') })
            : null}
        </Callout>
      ) : null}
      {done && done.failed.length === 0 && done.unread.length === 0 ? (
        <Callout tone="ok" role="status" className="mb-4" icon>
          {done.closed.length === 1
            ? localize('com_who_closed_named', { name: done.closed[0].name })
            : localize('com_who_closed_count', { count: done.closed.length })}
        </Callout>
      ) : null}
      {memories.isError ? (
        <Callout tone="error" role="alert" className="mb-4">
          {localize('com_who_memories_failed')}
        </Callout>
      ) : null}
      {functions.isError ? (
        <Callout tone="error" className="mb-4">
          {localize('com_who_open_failed')}
        </Callout>
      ) : null}

      {offered.length > 0 ? (
        <Block title={localize('com_who_open_title')} help={localize('com_who_open_help')}>
          <ul className={card}>
            {offered.map((fn) => {
              const levels = choosable(fn);
              const labelId = `who-fn-${fn.id}`;
              return (
                <li key={fn.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                  <span
                    id={labelId}
                    className="min-w-0 flex-1 basis-20 text-sm font-medium break-words"
                  >
                    {nameOf(fn)}
                  </span>
                  {levels.length > 1 ? (
                    <select
                      aria-labelledby={labelId}
                      className={`${SELECT} max-w-56`}
                      value={levels.includes(fn.level) ? fn.level : levels[levels.length - 1]}
                      disabled={choose.isLoading}
                      onChange={(event) => setLevel(fn, event.target.value as Level)}
                    >
                      {levels.map((level) => (
                        <option key={level} value={level}>
                          {localize(LEVEL_NAME[level])}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="text-text-secondary text-sm">
                      {localize('com_who_admin_closed')}
                    </span>
                  )}
                  {/* A line of its own: beside the name it would push the level onto the next one. */}
                  {fn.signIn && levels.length > 1 ? (
                    <Link
                      to="/settings?area=my-connections"
                      className="text-text-secondary basis-full text-xs underline"
                    >
                      {localize('com_who_sign_in')}
                    </Link>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {choose.isError ? (
            <Callout tone="error" className="mt-2">
              {localize('com_who_level_failed')}
            </Callout>
          ) : null}
        </Block>
      ) : null}

      <Block
        title={localize('com_who_tools_title')}
        help={localize('com_who_tools_help')}
        action={
          <div className="flex flex-wrap gap-2">
            {mayLetIn ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setConnecting(true)}
              >
                {localize('com_who_connect')}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="reject"
              className="min-h-11"
              disabled={busy}
              onClick={() => setClosingAll(true)}
            >
              {localize('com_who_close_all')}
            </Button>
          </div>
        }
      >
        {open.some(isTool) ? KINDS.slice(0, 3).map(group) : null}
        {/* Only when every kind was read can the page say that nobody is in. */}
        {!open.some(isTool) && unread.length === 0 ? (
          <div className="border-border-medium rounded-lg border border-dashed px-4 py-8 text-center">
            <p className="text-sm font-medium">{localize('com_who_empty_title')}</p>
            <p className="text-text-secondary mt-1 text-sm">{localize('com_who_empty')}</p>
          </div>
        ) : null}
      </Block>

      {open.some((each) => !isTool(each)) ? (
        <Block title={localize('com_who_shared_title')} help={localize('com_who_shared_help')}>
          {KINDS.slice(3).map(group)}
        </Block>
      ) : null}

      {ended.length > 0 ? (
        <Block title={localize('com_who_ended_title')} help={localize('com_who_ended_help')}>
          <ul className={card}>
            {ended.map((each) => (
              <li
                key={`${each.kind}-${each.id}`}
                className="flex flex-wrap items-center gap-2.5 py-3"
              >
                <Mark entry={each} />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium break-words">{each.name}</span>
                  <span className="text-text-secondary block text-xs">
                    {localize(ENDED[each.endedReason ?? ''] ?? 'com_who_ended_unknown', {
                      date: day(each.endedAt as string),
                    })}
                  </span>
                  {each.memories?.working ? (
                    <span className="text-text-secondary block text-xs" role="status">
                      {localize('com_who_memories_working')}
                    </span>
                  ) : null}
                  {each.memories?.failed ? (
                    <span className="text-status-error block text-xs" role="alert">
                      {localize('com_who_memories_unfinished')}
                    </span>
                  ) : null}
                  {each.memories?.saving && !each.memories.working ? (
                    <span className="text-text-secondary block text-xs">
                      {localize('com_who_memories_saving')}
                    </span>
                  ) : null}
                  {(each.memories?.removed ?? 0) > 0 ? (
                    <span className="text-text-secondary block text-xs">
                      {localize('com_who_memories_removed', { count: each.memories?.removed ?? 0 })}
                    </span>
                  ) : null}
                </span>
                {(each.memories?.saved ?? 0) > 0 && !each.memories?.working ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 md:min-h-9"
                    disabled={memories.isLoading}
                    onClick={() => memories.mutate({ id: each.id, remove: true })}
                  >
                    {localize('com_who_memories_remove', { count: each.memories?.saved ?? 0 })}
                  </Button>
                ) : null}
                {(each.memories?.removed ?? 0) > 0 && !each.memories?.working ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 md:min-h-9"
                    disabled={memories.isLoading}
                    onClick={() => memories.mutate({ id: each.id, remove: false })}
                  >
                    {localize('com_who_memories_restore')}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </Block>
      ) : null}

      {opening ? (
        <StepDialog
          open
          onOpenChange={(next) => (next ? undefined : setOpening(null))}
          title={localize(openingTitle(opening.level), { name: nameOf(opening.fn) })}
          step={0}
          steps={1}
          footer={
            <>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setOpening(null)}
              >
                {localize('com_ui_cancel')}
              </Button>
              <Button
                type="button"
                variant="submit"
                className="min-h-11"
                onClick={() => {
                  choose.mutate({ id: opening.fn.id, level: opening.level });
                  setOpening(null);
                }}
              >
                {unread.includes('apps') ? localize('com_who_opening_anyway') : null}
                {!unread.includes('apps') && apps.length > 0
                  ? localize('com_who_opening_confirm', { count: apps.length })
                  : null}
                {!unread.includes('apps') && apps.length === 0
                  ? localize('com_who_opening_plain')
                  : null}
              </Button>
            </>
          }
        >
          {unread.includes('apps') ? (
            <Callout tone="warn">{localize('com_who_opening_unread')}</Callout>
          ) : null}
          {opening.fn.kind === 'voice' ? (
            <Callout tone="warn">{localize('com_who_opening_voice')}</Callout>
          ) : null}
          {apps.length > 0 ? <p className="text-sm">{localize('com_who_opening_who')}</p> : null}
          <ul className={apps.length > 0 ? card : 'hidden'}>
            {apps.map((each) => (
              <li key={each.id} className="flex items-center gap-2.5 py-2 text-sm">
                <Mark entry={each} />
                <span className="min-w-0 break-words">{each.name}</span>
              </li>
            ))}
          </ul>
          {addsWriting(opening.fn.level, opening.level) ? (
            <Callout tone="warn">{localize('com_who_opening_no_asking')}</Callout>
          ) : null}
          <p className="text-text-secondary text-sm">{localize('com_who_opening_later')}</p>
        </StepDialog>
      ) : null}

      {forgetting ? (
        <StepDialog
          open
          onOpenChange={(next) => (next ? undefined : setForgetting(null))}
          title={localize('com_who_forget_title', { name: forgetting.name })}
          step={0}
          steps={1}
          footer={
            <>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setForgetting(null)}
              >
                {localize('com_ui_cancel')}
              </Button>
              {forgetting.memories?.paused ? (
                <Button
                  type="button"
                  variant="destructive"
                  className="min-h-11"
                  onClick={() => shut(forgetting, false)}
                >
                  {localize('com_who_forget_close')}
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => shut(forgetting, false)}
                  >
                    {localize('com_who_forget_keep')}
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    className="min-h-11"
                    onClick={() => shut(forgetting, true)}
                  >
                    {localize('com_who_forget_remove')}
                  </Button>
                </>
              )}
            </>
          }
        >
          <p className="text-sm">{forgetText(forgetting)}</p>
        </StepDialog>
      ) : null}

      {closingAll ? (
        <StepDialog
          open
          onOpenChange={(next) => (next ? undefined : setClosingAll(false))}
          title={localize('com_who_close_all_title')}
          step={0}
          steps={1}
          footer={
            <>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setClosingAll(false)}
              >
                {localize('com_ui_cancel')}
              </Button>
              <Button
                type="button"
                variant="destructive"
                className="min-h-11"
                loading={closeAll.isLoading}
                disabled={busy}
                onClick={closeEvery}
              >
                {localize('com_who_close_all')}
              </Button>
            </>
          }
        >
          <p className="text-sm">{localize('com_who_close_all_text')}</p>
          <ul className={open.length > 0 ? card : 'hidden'}>
            {KINDS.map((kind) => {
              const rows = open.filter((each) => each.kind === kind);
              if (rows.length === 0) {
                return null;
              }
              return (
                <li key={kind} className="py-2 text-sm">
                  <span className="font-medium">
                    {localize(KIND_TITLE[kind])}: {rows.map((each) => each.name).join(', ')}
                  </span>
                  <span className="text-text-secondary block text-xs">
                    {localize(CLOSING[kind])}
                  </span>
                </li>
              );
            })}
          </ul>
          {unread.length > 0 ? (
            <Callout tone="warn">
              {localize('com_who_unread_close', {
                kinds: unread.map((name) => localize(UNREAD[name])).join(', '),
              })}
            </Callout>
          ) : null}
        </StepDialog>
      ) : null}

      {linked ? (
        <StepDialog
          open
          onOpenChange={(next) => (next ? undefined : setLinking(null))}
          title={linked.name}
          step={0}
          steps={1}
          footer={
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setLinking(null)}
            >
              {localize('com_ui_done')}
            </Button>
          }
        >
          <div className="flex items-start justify-between gap-4">
            <span className="min-w-0">
              <span id="who-expiry" className="block text-sm font-medium">
                {localize('com_who_expiry_switch')}
              </span>
              <span className="text-text-secondary block text-xs">
                {linked.ends
                  ? localize('com_who_expiry_on', { date: day(linked.ends) })
                  : localize('com_who_expiry_off')}
              </span>
              {linked.kind === 'chat' && linked.anyone ? (
                <span className="text-text-secondary mt-1 block text-xs">
                  {localize('com_who_expiry_anyone')}
                </span>
              ) : null}
            </span>
            <Switch
              aria-labelledby="who-expiry"
              checked={linked.ends !== null}
              disabled={expiry.isLoading || (linked.kind === 'chat' && linked.anyone === true)}
              onCheckedChange={(expires) => expiry.mutate({ entry: linked, expires })}
            />
          </div>
          {expiry.isError ? (
            <Callout tone="error">{localize('com_who_expiry_failed')}</Callout>
          ) : null}
        </StepDialog>
      ) : null}

      {connecting ? (
        <StepDialog
          open
          onOpenChange={(next) => (next ? undefined : setConnecting(false))}
          title={localize('com_who_connect')}
          step={0}
          steps={1}
          footer={
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setConnecting(false)}
            >
              {localize('com_ui_done')}
            </Button>
          }
        >
          <p className="text-sm">{localize('com_who_connect_how')}</p>
          <code className="bg-surface-tertiary rounded-md px-3 py-2 text-xs break-all">
            {`${window.location.origin}/mcp`}
          </code>
          <div className="flex flex-wrap gap-2">
            <CopyLink link={`${window.location.origin}/mcp`} label={localize('com_ui_copy')} />
          </div>
          <p className="text-text-secondary text-sm">{localize('com_who_connect_after')}</p>
        </StepDialog>
      ) : null}
    </div>
  );
}
