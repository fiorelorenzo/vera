import { Fragment, useId, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn } from '~/utils';
import type { AccountsAnswer } from '../accounts/types';
import { voiceLabel } from '../labels';
import type { Staged } from '../ops';
import type { ModelJob, Path } from '../types';
import { Callout, ENTER } from '../ui';
import { ManageButton } from './AccountsTable';
import { useDefaultLabel, useModelName } from './Defaults';
import { GivenChips } from './GivenTo';
import { EffortPicker, EFFORT_WORDS } from './EffortPicker';
import { Cell, Grid, GridRow } from './Grid';
import { JobAccounts, accountLabel } from './JobAccounts';
import { JOB_GROUPS, jobRows } from './jobs';
import type { JobRow, Payer } from './jobs';
import { SERVICE_NAME as PLAN_NAME } from './kindUi';
import { ModelPicker } from './ModelPicker';

type Config = Record<string, any>;

/** Who pays for a job, said in words: the provider's key, the accounts given to it, the person whose chat it is, or a warning. */
function PayerCell({ row }: { row: JobRow }) {
  const t = useLocalize();
  if (row.job.holder !== 'memory' || row.payer.kind === 'off') {
    return <JobPayer row={row} />;
  }
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-sm">{t('com_tenant_settings_services_pays_archive')}</p>
      <p className="text-text-secondary text-xs">{t('com_tenant_settings_services_pays_group')}</p>
      <JobPayer row={row} />
    </div>
  );
}

/** Whose memory waits, under the row of the memory job. */
function MemoryWaiting({ people }: { people: string[] }) {
  const t = useLocalize();
  return (
    <div className="mt-1.5" data-testid="memory-waiting">
      <Callout tone="warn" className="flex items-start gap-1.5">
        <TriangleAlert aria-hidden="true" className="text-status-warning mt-0.5 h-4 w-4 shrink-0" />
        <span className="break-words">
          {t('com_tenant_settings_services_memory_waiting', { people: people.join(', ') })}
        </span>
      </Callout>
    </div>
  );
}

/** The payer of a job's calls; of the memory job, the payer of the group archive's. */
function JobPayer({ row }: { row: JobRow }) {
  const t = useLocalize();
  const payer: Payer = row.payer;
  switch (payer.kind) {
    case 'off':
      return (
        <p className="text-text-secondary text-sm">{t('com_tenant_settings_services_pays_off')}</p>
      );
    case 'person':
      return <p className="text-sm">{t('com_tenant_settings_services_pays_person')}</p>;
    case 'key':
      return (
        <p className="text-sm">
          {t('com_tenant_settings_services_pays_key', { provider: payer.provider })}
        </p>
      );
    case 'accounts':
      return (
        <div className="flex flex-col gap-1.5">
          <p className="text-sm">
            {t('com_tenant_settings_services_pays_accounts', { plan: t(PLAN_NAME[payer.plan]) })}
          </p>
          <GivenChips
            names={payer.accounts.map(accountLabel)}
            empty="nobody"
            testId={`job-accounts-${row.job.id}`}
          />
        </div>
      );
    case 'no_account':
      return (
        <div data-testid={`job-warning-${row.job.id}`}>
          <Callout tone="warn" className="flex items-start gap-1.5">
            <TriangleAlert
              aria-hidden="true"
              className="text-status-warning mt-0.5 h-4 w-4 shrink-0"
            />
            <span>
              <span className="block font-medium">
                {t('com_tenant_settings_services_pays_none', { plan: t(PLAN_NAME[payer.plan]) })}
              </span>
              {row.job.stops ? (
                <span className="text-text-secondary block">
                  {t(row.job.stops as TranslationKeys)}
                </span>
              ) : null}
            </span>
          </Callout>
        </div>
      );
    default:
      return (
        <p className="text-text-secondary text-sm">
          {t('com_tenant_settings_services_pays_unknown', { plan: t(PLAN_NAME[payer.plan]) })}
        </p>
      );
  }
}

function JobLine({
  row,
  name,
  followed,
  config,
  answer,
  canWrite,
  canManage,
  onChange,
}: {
  row: JobRow;
  name: string;
  /** The name of the job whose chosen model this one takes. */
  followed: string | undefined;
  config: Config;
  answer: AccountsAnswer | undefined;
  canWrite: boolean;
  canManage: boolean;
  onChange: (path: Path, value: unknown) => void;
}) {
  const t = useLocalize();
  const modelName = useModelName(config);
  const defaultLabel = useDefaultLabel(config);
  const [open, setOpen] = useState<'model' | 'accounts' | null>(null);
  const panel = useId();
  const labelId = useId();
  const { job, chosen, fallback, payer } = row;
  const conversation = job.follows === 'conversation';
  /** Unset, the job runs on each scheduled chat's voice: no one model names it. */
  const voices = job.follows === 'voice';
  const ref = chosen ?? (conversation || voices ? undefined : fallback);
  let model = t('com_tenant_settings_models_default_none');
  if (ref) model = modelName(ref);
  else if (conversation) model = t('com_tenant_settings_jobs_conversation');
  else if (voices) model = t('com_tenant_settings_jobs_voice');

  let tag = t('com_tenant_settings_models_default');
  if (job.inactive !== undefined) tag = t('com_tenant_settings_jobs_tag_off');
  else if (row.staged) {
    tag = chosen
      ? t('com_tenant_settings_jobs_tag_staged')
      : t('com_tenant_settings_jobs_tag_staged_default');
  } else if (row.effort?.staged) tag = t('com_tenant_settings_jobs_tag_staged');
  else if (chosen) tag = t('com_tenant_settings_jobs_tag_chosen');
  else if (followed) tag = t('com_tenant_settings_jobs_tag_follows', { name: followed });

  const holder = job.holder;
  const manageable =
    holder !== undefined &&
    (payer.kind === 'accounts' || payer.kind === 'no_account' || payer.kind === 'unknown');
  const toggle = (which: 'model' | 'accounts') => setOpen(open === which ? null : which);

  let body: JSX.Element | null = null;
  if (open === 'model') {
    body = (
      <div className={cn('flex flex-col gap-2', ENTER)}>
        <ModelPicker
          config={config}
          label={name}
          labelledBy={labelId}
          value={chosen}
          disabled={!canWrite}
          groups={row.candidates}
          clearLabel={
            (conversation && t('com_tenant_settings_jobs_default_conversation')) ||
            (voices && t('com_tenant_settings_jobs_default_voice')) ||
            defaultLabel(fallback)
          }
          onClear={() => onChange(job.path, undefined)}
          onChange={(next) => onChange(job.path, next)}
        />
        {job.note ? (
          <p className="text-text-secondary text-xs">{t(job.note as TranslationKeys)}</p>
        ) : null}
        {row.effort ? (
          <EffortPicker
            name={name}
            value={row.effort.value}
            unsetLabel={voices ? t('com_tenant_settings_jobs_effort_voice') : undefined}
            disabled={!canWrite}
            onChange={(next) => row.effort && onChange(row.effort.path, next)}
          />
        ) : null}
      </div>
    );
  } else if (open === 'accounts' && manageable) {
    body = (
      <JobAccounts
        holder={holder}
        name={name}
        plan={payer.plan}
        accounts={answer?.accounts ?? []}
        canGive={canManage && answer?.people !== undefined}
        onDone={() => setOpen(null)}
      />
    );
  }

  return (
    <GridRow
      columns="jobs"
      testId={`job-${job.id}`}
      state={job.inactive === undefined ? undefined : 'off'}
      panelId={panel}
      panel={body}
    >
      <Cell>
        <p id={labelId} className="text-text-primary text-sm font-semibold break-words">
          {name}
        </p>
        <p className="text-text-secondary text-xs break-words">{t(job.help as TranslationKeys)}</p>
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_model')}>
        <p className="text-sm break-words">{model}</p>
        {job.direct && chosen === undefined ? (
          <p className="text-text-secondary text-xs">
            {t('com_tenant_settings_jobs_direct', { model: modelName(job.direct) })}
          </p>
        ) : null}
        {row.effort?.value ? (
          <p className="text-text-secondary text-xs">
            {t('com_tenant_settings_jobs_effort_value', {
              effort: t(EFFORT_WORDS[row.effort.value] ?? 'com_tenant_settings_jobs_effort_normal'),
            })}
          </p>
        ) : null}
        <span
          className={cn(
            'mt-1 inline-block rounded border px-1.5 text-xs',
            chosen ? 'border-text-primary font-medium' : 'border-border-medium text-text-secondary',
          )}
        >
          {tag}
        </span>
      </Cell>
      <Cell label={t('com_tenant_settings_services_col_pays')}>
        <PayerCell row={row} />
        {holder === 'memory' && job.inactive === undefined && answer?.memoryWaiting?.length ? (
          <MemoryWaiting people={answer.memoryWaiting} />
        ) : null}
      </Cell>
      <Cell actions layout="stack">
        <Button
          type="button"
          variant="outline"
          aria-expanded={open === 'model'}
          aria-controls={open === 'model' ? panel : undefined}
          aria-label={
            open === 'model'
              ? t('com_tenant_settings_jobs_close_label', { name })
              : t('com_tenant_settings_jobs_change_label', { name })
          }
          disabled={!canWrite}
          onClick={() => toggle('model')}
        >
          {open === 'model'
            ? t('com_tenant_settings_jobs_close')
            : t('com_tenant_settings_jobs_change')}
        </Button>
        {chosen ? (
          <Button
            type="button"
            variant="outline"
            aria-label={t('com_tenant_settings_jobs_reset_label', { name })}
            disabled={!canWrite}
            onClick={() => onChange(job.path, undefined)}
          >
            {t('com_tenant_settings_jobs_reset')}
          </Button>
        ) : null}
        {manageable ? (
          <ManageButton
            name={name}
            open={open === 'accounts'}
            panel={panel}
            onClick={() => toggle('accounts')}
          />
        ) : null}
      </Cell>
    </GridRow>
  );
}

/**
 * Every job that calls a model, one row each, under three captions: the model it runs on, whether that is chosen or Vera's default, and who
 * pays. A row opens on the picker; the chosen model is staged like every other edit and reviewed in the foot bar. The list is the Settings
 * service's: a job added there is a row here with no change to this table.
 */
export function JobsTable({
  config,
  staged,
  jobs,
  accounts,
  lang,
  canWrite,
  canManage,
  onChange,
}: {
  config: Config;
  staged: Staged;
  jobs: readonly ModelJob[];
  /** What the accounts read answered; undefined while it is read, when there is no proxy, or when it failed. */
  accounts: AccountsAnswer | undefined;
  lang: string;
  canWrite: boolean;
  /** `users.manage`: giving an account to a service. */
  canManage: boolean;
  onChange: (path: Path, value: unknown) => void;
}) {
  const t = useLocalize();
  const rows = jobRows(config, staged, jobs, accounts);
  const nameOf = (id: string | undefined): string | undefined => {
    const job = jobs.find((entry) => entry.id === id);
    if (job === undefined) return undefined;
    if (job.voice === undefined) return t(job.name as TranslationKeys);
    const voice = ((config.voices ?? []) as Config[]).find((v) => String(v.id) === job.voice);
    return voice ? voiceLabel(voice, lang) : job.voice;
  };
  return (
    <div className="flex flex-col gap-3" data-testid="jobs-table">
      <Grid
        label={t('com_tenant_settings_pool_services_title')}
        columns="jobs"
        testId="jobs-grid"
        headers={[
          { id: 'job', label: t('com_tenant_settings_services_col_service') },
          { id: 'model', label: t('com_tenant_settings_pool_col_model') },
          { id: 'pays', label: t('com_tenant_settings_services_col_pays') },
          { id: 'actions', label: t('com_tenant_settings_pool_col_actions') },
        ]}
      >
        {JOB_GROUPS.filter((group) => rows.some((row) => row.job.group === group)).map((group) => (
          <Fragment key={group}>
            <div role="row" className="bg-surface-secondary px-4 py-2">
              <div role="rowheader" className="text-xs font-semibold">
                {t(`com_tenant_settings_jobs_group_${group}` as TranslationKeys)}
              </div>
            </div>
            {rows
              .filter((row) => row.job.group === group)
              .map((row) => (
                <JobLine
                  key={row.job.id}
                  row={row}
                  name={nameOf(row.job.id) ?? row.job.id}
                  followed={nameOf(row.follows)}
                  config={config}
                  answer={accounts}
                  canWrite={canWrite}
                  canManage={canManage}
                  onChange={onChange}
                />
              ))}
          </Fragment>
        ))}
      </Grid>
      <p className="text-text-secondary text-xs">{t('com_tenant_settings_services_note')}</p>
    </div>
  );
}
