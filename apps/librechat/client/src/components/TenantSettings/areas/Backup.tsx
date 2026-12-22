import { useState } from 'react';
import { CircleAlert, CircleCheck } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { InlineMark } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import {
  AreaIntro,
  AreaLoading,
  Block,
  CONTROL,
  Callout,
  FormRow,
  SELECT,
  TechnicalDetails,
  card,
} from '../ui';
import { problemText } from '../useTenantSettings';
import { useBackups, useRunBackup, useShowBackupKey } from '../useBackups';
import type { BackupSchedule, BackupsAnswer } from '../useBackups';
import { backupDirText, stageBackup } from '../ops';
import type { Staged, StagedBackup } from '../ops';
import type { AreaProps } from './types';
import { formatSize, formatWeekday, formatWhen } from '~/utils';

const EVERY = ['off', 'day', 'week'] as const;

/** The service reports a step as an id from a fixed set; an id this page does not know is said as plain "working". */
export const PHASE_TEXT = {
  starting: 'com_tenant_settings_backup_running_starting',
  database: 'com_tenant_settings_backup_running_database',
  files: 'com_tenant_settings_backup_running_files',
  closing: 'com_tenant_settings_backup_running_closing',
  pruning: 'com_tenant_settings_backup_running_pruning',
} as const;

export const phaseKey = (phase: string) =>
  (PHASE_TEXT as Record<string, string | undefined>)[phase] ??
  ('com_tenant_settings_backup_running_working' as const);

/** A key the person has to take away from this machine: shown in full, with a button that copies it. */
function KeyBox({ value }: { value: string }) {
  const localize = useLocalize();
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <code
        data-testid="backup-key"
        className="border-border-medium bg-surface-secondary min-w-0 rounded-lg border px-3 py-2 text-sm break-all"
      >
        {value}
      </code>
      <Button
        type="button"
        variant="outline"
        className="min-h-11"
        onClick={() => {
          void navigator.clipboard.writeText(value).then(() => setCopied(true));
        }}
      >
        {copied
          ? localize('com_tenant_settings_backup_copied')
          : localize('com_tenant_settings_backup_copy')}
      </Button>
    </div>
  );
}

/** What the two blocks below share: the service's answer, what the bar holds for them, and the way to stage a change into it. */
type Staging = {
  data: BackupsAnswer;
  staged: Staged;
  stage: (next: StagedBackup) => void;
};

/** Where the copies go. A change waits in the bar with the rest, and nothing restarts when it is saved. */
function Destination({ data, staged, stage }: Staging) {
  const localize = useLocalize();
  const dir = staged.backup?.dir !== undefined ? (staged.backup.dir ?? '') : backupDirText(data);
  return (
    <Block
      title={localize('com_tenant_settings_backup_dir_title')}
      help={localize('com_tenant_settings_backup_dir_help')}
    >
      <FormRow label={localize('com_tenant_settings_backup_dir_label')} htmlFor="backup-dir">
        <Input
          id="backup-dir"
          className={CONTROL}
          value={dir}
          placeholder={data.defaultDir}
          autoComplete="off"
          onChange={(e) => stage({ dir: e.target.value })}
        />
      </FormRow>
    </Block>
  );
}

/** When copies are made and how many are kept; staged in the bar like the folder. */
function Schedule({ data, staged, stage, lang }: Staging & { lang: string }) {
  const localize = useLocalize();
  const schedule = staged.backup?.schedule ?? data.schedule;
  const { every, at, weekday, keep } = schedule;
  const change = (next: Partial<BackupSchedule>) => stage({ schedule: { ...schedule, ...next } });
  return (
    <Block
      title={localize('com_tenant_settings_backup_schedule_title')}
      help={localize('com_tenant_settings_backup_schedule_help')}
    >
      <div className="grid gap-4 sm:grid-cols-2 sm:items-end">
        <FormRow label={localize('com_tenant_settings_backup_every')} htmlFor="backup-every">
          <select
            id="backup-every"
            className={SELECT}
            value={every}
            onChange={(e) => change({ every: e.target.value as BackupSchedule['every'] })}
          >
            {EVERY.map((value) => (
              <option key={value} value={value}>
                {localize(`com_tenant_settings_backup_every_${value}` as const)}
              </option>
            ))}
          </select>
        </FormRow>
        {every === 'week' ? (
          <FormRow label={localize('com_tenant_settings_backup_weekday')} htmlFor="backup-weekday">
            <select
              id="backup-weekday"
              className={SELECT}
              value={weekday}
              onChange={(e) => change({ weekday: Number(e.target.value) })}
            >
              {[0, 1, 2, 3, 4, 5, 6].map((day) => (
                <option key={day} value={day}>
                  {formatWeekday(day, lang)}
                </option>
              ))}
            </select>
          </FormRow>
        ) : null}
        {every !== 'off' ? (
          <FormRow label={localize('com_tenant_settings_backup_at')} htmlFor="backup-at">
            <Input
              id="backup-at"
              type="time"
              className={CONTROL}
              value={at}
              onChange={(e) => change({ at: e.target.value })}
            />
          </FormRow>
        ) : null}
        <FormRow
          label={localize('com_tenant_settings_backup_keep')}
          help={localize('com_tenant_settings_backup_keep_help')}
          htmlFor="backup-keep"
        >
          <Input
            id="backup-keep"
            type="number"
            min={1}
            max={60}
            className={CONTROL}
            value={Number.isFinite(keep) ? String(keep) : ''}
            onChange={(e) => change({ keep: e.target.value === '' ? NaN : Number(e.target.value) })}
          />
        </FormRow>
      </div>
    </Block>
  );
}

/** Where the head keeps its uploads and pictures, and whether a copy carries them: the operator's choice in the tenant file, shown and not changed here. */
function FilesKept({ config }: { config: AreaProps['state']['config'] | undefined }) {
  const localize = useLocalize();
  const files = config?.storage?.files as
    | { kind?: string; bucket?: string; region?: string; container?: string }
    | undefined;
  const inBucket = files?.kind === 's3';
  const inContainer = files?.kind === 'azure-blob';
  return (
    <Block
      title={localize('com_tenant_settings_backup_files_title')}
      help={localize('com_tenant_settings_backup_files_help')}
    >
      {inBucket ? (
        <div data-testid="backup-files-bucket">
          <Callout tone="warn">
            {localize('com_tenant_settings_backup_files_bucket', {
              bucket: files?.bucket ?? '',
              region: files?.region ?? '',
            })}
          </Callout>
        </div>
      ) : null}
      {inContainer ? (
        <div data-testid="backup-files-container">
          <Callout tone="warn">
            {localize('com_tenant_settings_backup_files_container', {
              container: files?.container ?? 'files',
            })}
          </Callout>
        </div>
      ) : null}
      {!inBucket && !inContainer ? (
        <p className="text-sm" data-testid="backup-files-host">
          {localize('com_tenant_settings_backup_files_host')}
        </p>
      ) : null}
    </Block>
  );
}

/** The owner's copies of the whole installation: where they go, when they are made, the key that opens them and the copies kept. */
export default function Backup({ lang, staged, onFile, state }: AreaProps) {
  const localize = useLocalize();
  const backups = useBackups(true);
  const run = useRunBackup();
  const showKey = useShowBackupKey();

  if (backups.isLoading) {
    return <AreaLoading />;
  }
  if (backups.isError || !backups.data) {
    return (
      <Callout tone="error">
        {localize('com_tenant_settings_unavailable')}
        <TechnicalDetails text={problemText(backups.error)} />
      </Callout>
    );
  }
  const data = backups.data;
  const stageInto = (next: StagedBackup) => onFile((held) => stageBackup(held, data, next));
  const intro = (
    <AreaIntro
      title={localize('com_tenant_settings_area_backup')}
      text={localize('com_tenant_settings_backup_intro')}
    />
  );
  if (!data.supported) {
    return (
      <>
        {intro}
        <Callout tone="info">{data.reason || localize('com_tenant_settings_backup_off')}</Callout>
      </>
    );
  }
  const { running, last } = data;
  const busy = running !== null || run.isLoading;
  const newKey = run.data?.newKey ?? null;
  const runFailure = run.error ? problemText(run.error) : '';

  return (
    <>
      {intro}
      <Block title={localize('com_tenant_settings_backup_now_title')}>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            className="min-h-11"
            loading={run.isLoading}
            disabled={busy}
            onClick={() => run.mutate()}
          >
            {localize('com_tenant_settings_backup_now')}
          </Button>
        </div>
        {running ? (
          <Callout tone="info" role="status" className="mt-3 flex items-center gap-2">
            <InlineMark className="text-status-info shrink-0" />
            <span>{localize(phaseKey(running.phase) as TranslationKeys)}</span>
          </Callout>
        ) : null}
        {runFailure ? (
          <Callout tone="error" className="mt-3">
            {localize('com_tenant_settings_backup_not_started')}
            <TechnicalDetails text={runFailure} />
          </Callout>
        ) : null}
        {!running && last && !last.ok ? (
          <Callout tone="error" className="mt-3 flex items-start gap-2">
            <CircleAlert aria-hidden="true" className="text-status-error mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 break-words">
              {localize('com_tenant_settings_backup_last_failed', {
                when: formatWhen(last.finishedAt, lang),
              })}
              <TechnicalDetails text={last.error} />
            </span>
          </Callout>
        ) : null}
        {!running && last?.ok ? (
          <p className="text-text-secondary mt-2 flex items-center gap-1.5 text-sm">
            <CircleCheck aria-hidden="true" className="text-status-success h-4 w-4 shrink-0" />
            {localize('com_tenant_settings_backup_last_ok', {
              when: formatWhen(last.finishedAt, lang),
            })}
          </p>
        ) : null}
        {newKey ? (
          <div className="mt-3">
            <Callout tone="warn">
              <p className="font-medium">{localize('com_tenant_settings_backup_new_key_title')}</p>
              <p className="mt-1">{localize('com_tenant_settings_backup_new_key_text')}</p>
              <KeyBox value={newKey} />
            </Callout>
          </div>
        ) : null}
      </Block>

      <Block title={localize('com_tenant_settings_backup_key_title')}>
        {data.key.present ? (
          <>
            <p className="text-sm">
              {localize('com_tenant_settings_backup_key_present', {
                fingerprint: data.key.fingerprint ?? '',
              })}
            </p>
            {showKey.data ? (
              <KeyBox value={showKey.data.key} />
            ) : (
              <div className="mt-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  loading={showKey.isLoading}
                  onClick={() => showKey.mutate()}
                >
                  {localize('com_tenant_settings_backup_key_show')}
                </Button>
              </div>
            )}
            {showKey.error ? (
              <div role="alert" className="text-status-error mt-2 text-sm">
                {localize('com_tenant_settings_backup_key_not_shown')}
                <TechnicalDetails text={problemText(showKey.error)} />
              </div>
            ) : null}
          </>
        ) : (
          <p className="text-text-secondary text-sm">
            {localize('com_tenant_settings_backup_key_none')}
          </p>
        )}
      </Block>

      <FilesKept config={state?.config} />

      <Destination data={data} staged={staged} stage={stageInto} />
      <Schedule data={data} staged={staged} stage={stageInto} lang={lang} />

      <Block
        title={localize('com_tenant_settings_backup_copies_title')}
        help={localize('com_tenant_settings_backup_copies_help')}
      >
        {data.copies.length === 0 ? (
          <p className="text-text-secondary text-sm">
            {localize('com_tenant_settings_backup_copies_empty')}
          </p>
        ) : (
          <ul className={card}>
            {data.copies.map((copy) => (
              <li
                key={copy.name}
                className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3 text-sm"
              >
                <span className="min-w-0 font-medium break-all">{copy.name}</span>
                <span className="text-text-secondary">
                  {formatSize(copy.bytes, lang)}, {formatWhen(copy.modifiedAt, lang)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Block>
    </>
  );
}
