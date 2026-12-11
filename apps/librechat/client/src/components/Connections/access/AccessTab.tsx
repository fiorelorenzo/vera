import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, KeyRound } from 'lucide-react';
import { EmptyState, StatusBadge } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn, formatAgo, formatWhen } from '~/utils';
import { Segmented } from '~/components/TenantSettings/Choices';
import { Cell, Grid, GridRow } from '~/components/TenantSettings/models/Grid';
import { PersonCell, PersonMark } from '~/components/TenantSettings/PersonMark';
import { AreaLoading, Block, Callout } from '~/components/TenantSettings/ui';
import { usePeopleProfiles } from '~/components/TenantSettings/usePeople';
import type { PeopleProfiles } from '~/components/TenantSettings/usePeople';
import { ApprovalsBlock } from './ApprovalsBlock';
import { isRefused, useAccess, WINDOW_DAYS } from './api';
import type { AccessAnswer, AccessRow, KeyInfo } from './api';
import { END_LOOK, endKind, holderName, keyGroups, personGroups, revokedBy } from './model';
import type { KeyGroup } from './model';

type Lens = 'keys' | 'people';

const END_WORD = {
  active: 'com_access_state_active',
  released: 'com_access_state_released',
  revoked: 'com_access_state_revoked',
  expired: 'com_access_state_expired',
  refused: 'com_access_state_refused',
} as const satisfies Record<ReturnType<typeof endKind>, TranslationKeys>;

const REVOKED_WORD = {
  settings: 'com_access_revoked_settings',
  run_ended: 'com_access_revoked_run_ended',
  approval: 'com_access_revoked_approval',
  grant: 'com_access_revoked_grant',
  operator: 'com_access_revoked_operator',
} as const satisfies Record<ReturnType<typeof revokedBy>, TranslationKeys>;

const HOLDER_WORD = {
  run: 'com_access_holder_run',
  machine: 'com_access_holder_machine',
  job: 'com_access_holder_job',
} as const satisfies Record<'run' | 'machine' | 'job', TranslationKeys>;

/** Where a row happened, in words: "Run LOR-1149", "Machine desktop-2". */
function useHolderText() {
  const localize = useLocalize();
  return (row: AccessRow) => {
    const holder = holderName(row.holder);
    return localize(HOLDER_WORD[holder.kind], { 0: holder.name });
  };
}

/** How a row ended, as a badge with the icon, the tone and the words; a revoke says by whom. */
export function EndBadge({ row }: { row: AccessRow }) {
  const localize = useLocalize();
  const kind = endKind(row);
  const look = END_LOOK[kind];
  const word =
    kind === 'revoked' && !isRefused(row)
      ? localize(REVOKED_WORD[revokedBy(row.endedBy)])
      : localize(END_WORD[kind]);
  return <StatusBadge {...look} label={word} data-testid={`access-end-${kind}`} />;
}

const REASON_WORD: Record<string, TranslationKeys> = {
  'asks first': 'com_access_reason_asks_first',
  'not granted': 'com_access_reason_not_granted',
  withheld: 'com_access_reason_withheld',
  'too many leases held': 'com_access_reason_limit',
};

/** Why a lease was refused, in words where the service's reason is one the page knows, and as the service wrote it otherwise. */
function Reason({ text }: { text: string }) {
  const localize = useLocalize();
  const key = REASON_WORD[text];
  return (
    <span className="text-text-secondary mt-1 block text-xs break-words">
      {key ? localize(key) : text}
    </span>
  );
}

/** What a key asks of the person: nothing, or their yes first. */
function ModeBadge({ info }: { info: KeyInfo | undefined }) {
  const localize = useLocalize();
  if (!info) return null;
  return info.asks ? (
    <StatusBadge {...LOOK.attention} label={localize('com_access_mode_ask')} />
  ) : (
    <StatusBadge {...LOOK.done} label={localize('com_access_mode_auto')} />
  );
}

/** A key's name, and under it what it is: "ssh-key · shared". */
function KeyName({ name, info }: { name: string; info: KeyInfo | undefined }) {
  const localize = useLocalize();
  return (
    <span className="block min-w-0">
      <span className="text-text-primary block text-sm font-semibold break-words">{name}</span>
      {info ? (
        <span className="text-text-secondary block text-xs">
          {info.type} ·{' '}
          {localize(
            info.class === 'shared' ? 'com_access_class_shared' : 'com_access_class_personal',
          )}
        </span>
      ) : null}
    </span>
  );
}

const PLURAL = {
  uses: ['com_access_uses_one', 'com_access_uses_other'],
  leases: ['com_access_leases_one', 'com_access_leases_other'],
  refused: ['com_access_refused_one', 'com_access_refused_other'],
  keys: ['com_access_keys_one', 'com_access_keys_other'],
} as const satisfies Record<string, readonly [TranslationKeys, TranslationKeys]>;

/** A count with its noun: the language's own one/other pair. */
function usePlural() {
  const localize = useLocalize();
  return (kind: keyof typeof PLURAL, count: number) =>
    localize(PLURAL[kind][count === 1 ? 0 : 1], { count });
}

const MARKS = 4;

/** The people who used a key, as marks side by side; the names are on the rows under it. */
function People({ emails, profiles }: { emails: string[]; profiles: PeopleProfiles }) {
  const localize = useLocalize();
  const shown = emails.slice(0, MARKS);
  return (
    <span
      className="flex items-center"
      role="img"
      aria-label={emails.map((email) => profiles[email.toLowerCase()]?.name ?? email).join(', ')}
      title={localize('com_access_people_title')}
    >
      {shown.map((email, index) => (
        <PersonMark
          key={email}
          email={email}
          name={profiles[email.toLowerCase()]?.name}
          avatar={profiles[email.toLowerCase()]?.avatar}
          className={index > 0 ? 'ring-surface-primary -ml-1.5 ring-2' : undefined}
        />
      ))}
      {emails.length > MARKS ? (
        <span className="text-text-secondary ml-1.5 text-xs">+{emails.length - MARKS}</span>
      ) : null}
    </span>
  );
}

/** One lease or refusal under a key: who, from where, when, how often, how it ended. */
function DetailRow({
  row,
  lang,
  profiles,
  showPerson,
}: {
  row: AccessRow;
  lang: string;
  profiles: PeopleProfiles;
  showPerson: boolean;
}) {
  const plural = usePlural();
  const holderText = useHolderText();
  const at = isRefused(row) ? row.at : row.issuedAt;
  return (
    <li
      data-testid="access-detail"
      className="grid grid-cols-1 gap-x-4 gap-y-1 py-2 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.1fr)] md:items-center"
    >
      {showPerson ? <PersonCell email={row.holder.person} profiles={profiles} /> : <span />}
      <span className="text-text-primary min-w-0 text-sm break-words">
        {holderText(row)}
        {!isRefused(row) && row.scope ? (
          <span className="text-text-secondary block text-xs">{row.scope.replace(':', ' ')}</span>
        ) : null}
      </span>
      <span className="text-text-primary text-sm">
        {formatWhen(at, lang)}
        {!isRefused(row) ? (
          <span className="text-text-secondary"> · {plural('uses', row.uses)}</span>
        ) : null}
      </span>
      <span className="min-w-0">
        <EndBadge row={row} />
        {isRefused(row) ? <Reason text={row.reason} /> : null}
      </span>
    </li>
  );
}

/** A key, its summary, and (when opened) the leases that make it up. */
function KeyRow({
  group,
  info,
  lang,
  profiles,
}: {
  group: KeyGroup;
  info: KeyInfo | undefined;
  lang: string;
  profiles: PeopleProfiles;
}) {
  const localize = useLocalize();
  const plural = usePlural();
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <GridRow
      columns="accessKeys"
      testId="access-key-row"
      panelId={open ? panel : undefined}
      panel={
        open ? (
          <ul className="divide-border-light bg-surface-secondary divide-y rounded-md px-3">
            {group.rows.map((row, index) => (
              <DetailRow
                key={row.id ?? `${row.secret}-${index}`}
                row={row}
                lang={lang}
                profiles={profiles}
                showPerson
              />
            ))}
          </ul>
        ) : undefined
      }
    >
      <Cell label={localize('com_access_col_key')}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? panel : undefined}
          onClick={() => setOpen((on) => !on)}
          className="focus-visible:outline-text-primary flex min-h-11 w-full items-start gap-2 text-left focus-visible:outline focus-visible:outline-2"
        >
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'text-text-secondary mt-0.5 size-4 shrink-0 motion-safe:transition-transform',
              open ? 'rotate-180' : '',
            )}
          />
          <KeyName name={group.secret} info={info} />
        </button>
      </Cell>
      <Cell label={localize('com_access_col_people')}>
        <People emails={group.people} profiles={profiles} />
      </Cell>
      <Cell label={localize('com_access_col_last')} className="text-sm">
        {formatAgo(group.last, lang)}
      </Cell>
      <Cell label={localize('com_access_col_period', { count: WINDOW_DAYS })} className="text-sm">
        {plural('leases', group.leases)}
        {group.refused > 0 ? (
          <span className="text-text-secondary block text-xs">
            {plural('refused', group.refused)}
          </span>
        ) : null}
      </Cell>
      <Cell label={localize('com_access_col_mode')} className="md:flex md:justify-end">
        <ModeBadge info={info} />
      </Cell>
    </GridRow>
  );
}

function ByKey({
  answer,
  lang,
  profiles,
}: {
  answer: AccessAnswer;
  lang: string;
  profiles: PeopleProfiles;
}) {
  const localize = useLocalize();
  return (
    <Grid
      label={localize('com_access_lens_keys')}
      columns="accessKeys"
      testId="access-keys-grid"
      headers={[
        { id: 'key', label: localize('com_access_col_key') },
        { id: 'people', label: localize('com_access_col_people') },
        { id: 'last', label: localize('com_access_col_last') },
        { id: 'period', label: localize('com_access_col_period', { count: WINDOW_DAYS }) },
        { id: 'mode', label: localize('com_access_col_mode') },
      ]}
    >
      {keyGroups(answer).map((group) => (
        <KeyRow
          key={group.secret}
          group={group}
          info={answer.keys[group.secret]}
          lang={lang}
          profiles={profiles}
        />
      ))}
    </Grid>
  );
}

function ByPerson({
  answer,
  lang,
  profiles,
}: {
  answer: AccessAnswer;
  lang: string;
  profiles: PeopleProfiles;
}) {
  const localize = useLocalize();
  const plural = usePlural();
  return (
    <Grid
      label={localize('com_access_lens_people')}
      columns="accessPeople"
      testId="access-people-grid"
      headers={[
        { id: 'person', label: localize('com_access_col_person') },
        { id: 'keys', label: localize('com_access_col_keys') },
        { id: 'last', label: localize('com_access_col_last') },
        { id: 'period', label: localize('com_access_col_period', { count: WINDOW_DAYS }) },
      ]}
    >
      {personGroups(answer).map((group) => (
        <GridRow key={group.person} columns="accessPeople" testId="access-person-row">
          <Cell label={localize('com_access_col_person')}>
            <PersonCell email={group.person} profiles={profiles} />
          </Cell>
          <Cell label={localize('com_access_col_keys')} className="text-sm break-words">
            {group.secrets.join(', ')}
            <span className="text-text-secondary block text-xs">
              {plural('keys', group.secrets.length)}
            </span>
          </Cell>
          <Cell label={localize('com_access_col_last')} className="text-sm">
            {formatAgo(group.last, lang)}
          </Cell>
          <Cell
            label={localize('com_access_col_period', { count: WINDOW_DAYS })}
            className="text-sm md:text-right"
          >
            {plural('leases', group.leases)}
            {group.refused > 0 ? (
              <span className="text-text-secondary block text-xs">
                {plural('refused', group.refused)}
              </span>
            ) : null}
          </Cell>
        </GridRow>
      ))}
    </Grid>
  );
}

/** A person's own rows, flat: the key, where it was used from, when, how often and how it ended. */
function Mine({ answer, lang }: { answer: AccessAnswer; lang: string }) {
  const localize = useLocalize();
  const holderText = useHolderText();
  return (
    <Grid
      label={localize('com_access_mine_title')}
      columns="accessMine"
      testId="access-mine-grid"
      headers={[
        { id: 'key', label: localize('com_access_col_key') },
        { id: 'from', label: localize('com_access_col_from') },
        { id: 'when', label: localize('com_access_col_when') },
        { id: 'uses', label: localize('com_access_col_uses') },
        { id: 'state', label: localize('com_access_col_state') },
      ]}
    >
      {answer.rows.map((row, index) => (
        <GridRow
          key={row.id ?? `${row.secret}-${index}`}
          columns="accessMine"
          testId="access-mine-row"
        >
          <Cell label={localize('com_access_col_key')}>
            <KeyName name={row.secret} info={answer.keys[row.secret]} />
          </Cell>
          <Cell label={localize('com_access_col_from')} className="text-sm break-words">
            {holderText(row)}
            {!isRefused(row) && row.scope ? (
              <span className="text-text-secondary block text-xs">
                {row.scope.replace(':', ' ')}
              </span>
            ) : null}
          </Cell>
          <Cell label={localize('com_access_col_when')} className="text-sm">
            {formatWhen(isRefused(row) ? row.at : row.issuedAt, lang)}
          </Cell>
          <Cell label={localize('com_access_col_uses')} className="text-sm">
            {isRefused(row) ? '' : row.uses}
          </Cell>
          <Cell
            label={localize('com_access_col_state')}
            className="md:flex md:flex-col md:items-end"
          >
            <EndBadge row={row} />
            {isRefused(row) ? <Reason text={row.reason} /> : null}
          </Cell>
        </GridRow>
      ))}
    </Grid>
  );
}

/**
 * The Access views (LOR-1150): who held which key, from where, when and how it ended, over the last month, read from the broker's record through the Settings
 * service. For an administrator (`mine` false) it is every key they may see, as a lens per key or per person; for a person it is their own rows, flat. A value
 * is nowhere in the answer, and another person's personal key is not in an administrator's.
 */
function AccessLog({
  mine,
  lang,
  profiles,
}: {
  mine: boolean;
  lang: string;
  profiles: PeopleProfiles;
}) {
  const localize = useLocalize();
  const access = useAccess();
  const [lens, setLens] = useState<Lens>('keys');
  const title = localize(mine ? 'com_access_mine_title' : 'com_access_title');
  if (access.isLoading) return <AreaLoading />;
  if (access.isError || !access.data) {
    return <Callout tone="error">{localize('com_access_unavailable')}</Callout>;
  }
  const answer = access.data;
  let body: ReactNode;
  if (answer.rows.length === 0) {
    body = (
      <EmptyState
        icon={KeyRound}
        title={localize('com_access_empty_title')}
        description={localize('com_access_empty', { count: WINDOW_DAYS })}
      />
    );
  } else if (mine) {
    body = <Mine answer={answer} lang={lang} />;
  } else if (lens === 'keys') {
    body = <ByKey answer={answer} lang={lang} profiles={profiles} />;
  } else {
    body = <ByPerson answer={answer} lang={lang} profiles={profiles} />;
  }
  return (
    <Block
      title={title}
      help={localize(mine ? 'com_access_mine_help' : 'com_access_help', { count: WINDOW_DAYS })}
      action={
        mine ? undefined : (
          <Segmented
            label={localize('com_access_lens_label')}
            value={lens}
            onChange={(next) => setLens(next as Lens)}
            options={[
              { value: 'keys', label: localize('com_access_lens_keys') },
              { value: 'people', label: localize('com_access_lens_people') },
            ]}
          />
        )
      }
    >
      {body}
      {answer.truncated ? (
        <p className="text-text-secondary mt-2 text-xs">{localize('com_access_truncated')}</p>
      ) : null}
      {mine ? null : (
        <p className="text-text-secondary mt-3 text-xs">{localize('com_access_privacy')}</p>
      )}
    </Block>
  );
}

/** The Access tab: the standing approvals first (they are what a person can act on), then the record of who used what. */
export function AccessTab({ mine, lang }: { mine: boolean; lang: string }) {
  const profiles = usePeopleProfiles(!mine);
  return (
    <>
      <ApprovalsBlock profiles={profiles} showPerson={!mine} />
      <AccessLog mine={mine} lang={lang} profiles={profiles} />
    </>
  );
}
