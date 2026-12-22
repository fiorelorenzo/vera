import { useEffect, useState } from 'react';
import { CircleAlert, CircleCheck, Info } from 'lucide-react';
import { Button } from '@librechat/client';
import { InlineMark } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import {
  AreaIntro,
  AreaLoading,
  Block,
  Callout,
  DANGER,
  StepDialog,
  TechnicalDetails,
} from '../ui';
import { problemText } from '../useTenantSettings';
import { isActive, useCheckUpdates, useRollback, useRunUpdate, useUpdates } from '../useUpdates';
import type { UpdateRun } from '../useUpdates';
import type { AreaProps } from './types';
import { formatWhen } from '~/utils';

/** The service reports a step as an id from a fixed set; an id this page does not know is said as plain "working". */
const PHASES = [
  'starting',
  'pulling',
  'preparing',
  'services',
  'head',
  'checking',
  'switching',
  'draining',
  'agents',
  'done',
] as const;

export const stepKey = (kind: UpdateRun['kind'], phase: string) => {
  const id = (PHASES as readonly string[]).includes(phase) ? phase : 'working';
  return `com_tenant_settings_updates_${kind === 'rollback' ? 'rollback_step' : 'step'}_${id}` as TranslationKeys;
};

/** A failed poll during an update is not an error; only one that lasts this long is said, quietly. */
export const RECONNECT_AFTER_MS = 15_000;

function RollbackDialog({ version, onClose }: { version: string; onClose: () => void }) {
  const localize = useLocalize();
  const rollback = useRollback();
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title={localize('com_tenant_settings_updates_back_dialog_title', { version })}
      stepTitle={localize('com_tenant_settings_updates_back_dialog_step')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={DANGER}
            loading={rollback.isLoading}
            onClick={() => rollback.mutate(undefined, { onSuccess: onClose })}
          >
            {localize('com_tenant_settings_updates_back_dialog_confirm')}
          </Button>
        </>
      }
    >
      <p className="text-sm">
        {localize('com_tenant_settings_updates_back_dialog_what', { version })}
      </p>
      {rollback.error ? (
        <Callout tone="error">
          {localize('com_tenant_settings_updates_back_not_started')}
          <TechnicalDetails text={problemText(rollback.error)} />
        </Callout>
      ) : null}
    </StepDialog>
  );
}

/** The installation's version, updating it in place, and going back to the release before. */
export default function Updates({ lang }: AreaProps) {
  const localize = useLocalize();
  const updates = useUpdates(true);
  const check = useCheckUpdates();
  const run = useRunUpdate();
  const [confirming, setConfirming] = useState(false);
  const data = updates.data;
  const failing = data !== undefined && updates.errorUpdatedAt > updates.dataUpdatedAt;
  const [late, setLate] = useState(false);

  useEffect(() => {
    if (!failing) {
      setLate(false);
      return undefined;
    }
    const timer = setTimeout(() => setLate(true), RECONNECT_AFTER_MS);
    return () => clearTimeout(timer);
  }, [failing]);

  if (updates.isLoading) {
    return <AreaLoading />;
  }
  if (!data) {
    return (
      <Callout tone="error">
        {localize('com_tenant_settings_unavailable')}
        <TechnicalDetails text={problemText(updates.error)} />
      </Callout>
    );
  }
  const intro = (
    <AreaIntro
      title={localize('com_tenant_settings_area_updates')}
      text={localize('com_tenant_settings_updates_intro')}
    />
  );
  if (!data.supported) {
    return (
      <>
        {intro}
        <Callout tone="info">
          {localize('com_tenant_settings_updates_unsupported')}
          <TechnicalDetails text={data.reason} />
        </Callout>
      </>
    );
  }

  const { update, newest, previous } = data;
  const active = isActive(data);
  const busy = active || run.isLoading || check.isLoading;
  const version = data.running?.version ?? null;
  const runFailure = run.error ? problemText(run.error) : '';
  const checkFailure = check.error ? problemText(check.error) : '';

  let runningText = localize('com_tenant_settings_updates_running', { version: version ?? '' });
  if (version === null) {
    runningText = localize('com_tenant_settings_updates_unknown');
  } else if (data.running?.installedAt) {
    runningText = localize('com_tenant_settings_updates_running_since', {
      version,
      when: formatWhen(data.running.installedAt, lang),
    });
  }

  let state = (
    <p className="text-text-secondary mt-3 text-sm">
      {localize('com_tenant_settings_updates_none')}
    </p>
  );
  if (data.checkError) {
    state = (
      <Callout tone="warn" className="mt-3 flex items-start gap-2">
        <CircleAlert aria-hidden="true" className="text-status-warning mt-0.5 h-4 w-4 shrink-0" />
        <span className="min-w-0 break-words">
          {localize('com_tenant_settings_updates_check_failed')}
          <TechnicalDetails text={data.checkError} />
        </span>
      </Callout>
    );
  } else if (data.newer && newest) {
    state = (
      <Callout tone="info" className="mt-3 flex items-start gap-2">
        <Info aria-hidden="true" className="text-status-info mt-0.5 h-4 w-4 shrink-0" />
        <span>
          {localize('com_tenant_settings_updates_available', { version: newest.version })}
        </span>
      </Callout>
    );
  } else if (newest) {
    state = (
      <p className="mt-3 flex items-center gap-1.5 text-sm">
        <CircleCheck aria-hidden="true" className="text-status-success h-4 w-4 shrink-0" />
        {localize('com_tenant_settings_updates_uptodate')}
      </p>
    );
  }

  return (
    <>
      {intro}
      <Block title={localize('com_tenant_settings_updates_running_title')}>
        <p className="text-sm font-medium">{runningText}</p>
        {state}
        {data.checkedAt ? (
          <p className="text-text-secondary mt-1 text-sm">
            {localize('com_tenant_settings_updates_checked', {
              when: formatWhen(data.checkedAt, lang),
            })}
          </p>
        ) : null}
        <div className="mt-3">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            loading={check.isLoading}
            disabled={busy}
            onClick={() => check.mutate()}
          >
            {localize('com_tenant_settings_updates_check')}
          </Button>
        </div>
        {checkFailure ? (
          <Callout tone="error" className="mt-3">
            {localize('com_tenant_settings_updates_check_failed')}
            <TechnicalDetails text={checkFailure} />
          </Callout>
        ) : null}
      </Block>

      <Block title={localize('com_tenant_settings_updates_action_title')}>
        <p className="text-text-secondary text-sm">
          {localize('com_tenant_settings_updates_action_text')}
        </p>
        <div className="mt-3">
          <Button
            type="button"
            className="min-h-11"
            loading={run.isLoading}
            disabled={busy || !data.newer || !newest}
            onClick={() => run.mutate(undefined)}
          >
            {localize('com_tenant_settings_updates_action', { version: newest?.version ?? '' })}
          </Button>
        </div>
        {runFailure ? (
          <Callout tone="error" className="mt-3">
            {localize('com_tenant_settings_updates_not_started')}
            <TechnicalDetails text={runFailure} />
          </Callout>
        ) : null}
        {active && update ? (
          <Callout tone="info" role="status" className="mt-3">
            <div className="flex items-center gap-2">
              <InlineMark className="text-status-info shrink-0" />
              <span>{localize(stepKey(update.kind, update.phase), { to: update.to })}</span>
            </div>
            {update.detail ? (
              <p className="text-text-secondary mt-1 text-sm break-words">{update.detail}</p>
            ) : null}
            {update.phase === 'agents' ? (
              <p className="mt-2">
                {localize('com_tenant_settings_updates_agents_waiting', {
                  count: update.agentsRunning,
                })}
              </p>
            ) : null}
            {update.outcome === 'waiting' ? <TechnicalDetails text={update.message} /> : null}
          </Callout>
        ) : null}
        {active && late ? (
          <p role="status" className="text-text-secondary mt-2 text-sm">
            {localize('com_tenant_settings_updates_reconnecting')}
          </p>
        ) : null}
        {!active && update?.outcome === 'done' ? (
          <p className="mt-3 flex items-center gap-1.5 text-sm">
            <CircleCheck aria-hidden="true" className="text-status-success h-4 w-4 shrink-0" />
            {localize(
              update.kind === 'rollback'
                ? 'com_tenant_settings_updates_rolled_back_done'
                : 'com_tenant_settings_updates_done',
              { to: update.to },
            )}
          </p>
        ) : null}
        {!active && update?.outcome === 'rolled-back' ? (
          <Callout tone="warn" className="mt-3 flex items-start gap-2">
            <CircleAlert
              aria-hidden="true"
              className="text-status-warning mt-0.5 h-4 w-4 shrink-0"
            />
            <span className="min-w-0 break-words">
              {localize('com_tenant_settings_updates_rolled_back', {
                to: update.to,
                previous: version ?? previous?.version ?? '',
              })}
              <TechnicalDetails text={update.message} />
            </span>
          </Callout>
        ) : null}
        {!active && update?.outcome === 'failed' ? (
          <Callout tone="error" className="mt-3 flex items-start gap-2">
            <CircleAlert aria-hidden="true" className="text-status-error mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 break-words">
              {localize(
                update.kind === 'rollback'
                  ? 'com_tenant_settings_updates_rollback_failed'
                  : 'com_tenant_settings_updates_failed',
                { to: update.to },
              )}
              <TechnicalDetails text={update.message} />
            </span>
          </Callout>
        ) : null}
      </Block>

      {previous && !active ? (
        <Block
          title={localize('com_tenant_settings_updates_back_title')}
          help={localize('com_tenant_settings_updates_back_text')}
        >
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={busy}
            onClick={() => setConfirming(true)}
          >
            {localize('com_tenant_settings_updates_back', { version: previous.version })}
          </Button>
        </Block>
      ) : null}
      {confirming && previous ? (
        <RollbackDialog version={previous.version} onClose={() => setConfirming(false)} />
      ) : null}
    </>
  );
}
