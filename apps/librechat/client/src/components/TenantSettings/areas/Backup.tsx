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
  SAVE,
  SELECT,
  TechnicalDetails,
  card,
} from '../ui';
import { problemText } from '../useTenantSettings';
import { useBackups, useRunBackup, useSaveBackupSettings, useShowBackupKey } from '../useBackups';
import type { BackupSchedule, BackupsAnswer } from '../useBackups';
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

function Destination({ data }: { data: BackupsAnswer }) {
  const localize = useLocalize();
  const save = useSaveBackupSettings();
  const [dir, setDir] = useState(data.dir === data.defaultDir ? '' : data.dir);
  return (
    <Block
      title={localize('com_tenant_settings_backup_dir_title')}
      help={localize('com_tenant_settings_backup_dir_help')}
    >
      <FormRow
        label={localize('com_tenant_settings_backup_dir_label')}
        htmlFor="backup-dir"
        problem={save.error ? problemText(save.error) : null}
      >
        <Input
          id="backup-dir"
          className={CONTROL}
          value={dir}
          placeholder={data.defaultDir}
          autoComplete="off"
          onChange={(e) => setDir(e.target.value)}
        />
      </FormRow>
      <div className="mt-3">
        <Button
          type="button"
          className={SAVE}
          loading={save.isLoading}
          onClick={() => save.mutate({ dir: dir.trim() || null })}
        >
          {localize('com_tenant_settings_save')}
        </Button>
      </div>
    </Block>
  );
}

function Schedule({ data, lang }: { data: BackupsAnswer; lang: string }) {
  const localize = useLocalize();
  const save = useSaveBackupSettings();
  const [every, setEvery] = useState(data.schedule.every);
  const [at, setAt] = useState(data.schedule.at);
  const [weekday, setWeekday] = useState(data.schedule.weekday);
  const [keep, setKeep] = useState(String(data.schedule.keep));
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
            onChange={(e) => setEvery(e.target.value as BackupSchedule['every'])}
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
              onChange={(e) => setWeekday(Number(e.target.value))}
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
              onChange={(e) => setAt(e.target.value)}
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
            value={keep}
            onChange={(e) => setKeep(e.target.value)}
          />
        </FormRow>
      </div>
      {save.error ? (
        <p role="alert" className="text-status-error mt-2 text-sm">
          {problemText(save.error)}
        </p>
      ) : null}
      <div className="mt-3">
        <Button
          type="button"
          className={SAVE}
          loading={save.isLoading}
          onClick={() => save.mutate({ schedule: { every, at, weekday, keep: Number(keep) } })}
        >
          {localize('com_tenant_settings_save')}
        </Button>
      </div>
    </Block>
  );
}

/** The owner's copies of the whole installation: where they go, when they are made, the key that opens them and the copies kept. */
export default function Backup({ lang }: AreaProps) {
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

      <Destination data={data} />
      <Schedule data={data} lang={lang} />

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
