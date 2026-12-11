import { CircleCheck } from 'lucide-react';
import { InlineMark } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import { PeoplePicker } from './PeoplePicker';
import { Callout, Checklist } from '../ui';
import { problemText } from '../useTenantSettings';
import type { Service } from './kinds';
import { SERVICE_NAME } from './kindUi';
import { readCodeKey } from './catalogOps';

/** What the plan offers, as far as it is known: being read, not readable (with the service's code) or the list it answered. */
export type PlanOffer =
  | { state: 'loading' }
  | { state: 'failed'; code: string | undefined }
  | { state: 'found'; models: Array<{ id: string; label?: string }> };

/**
 * The last step of a plan, once its sign-in worked: what was found in words ("Claude plan, ada@example.com, works"), the models the plan
 * offers to turn on (only when no provider of the plan exists yet and the person may create one), who the account is given to (nobody to
 * start with, drawn amber) and what Finish will change. Nothing here is sent; the dialog sends it on Finish.
 */
export function AddPlanDone({
  service,
  email,
  people,
  canGive,
  given,
  onGiven,
  offer,
  ticked,
  onTicked,
  errors,
}: {
  service: Service;
  /** The signed-in account's email, when the list has it. */
  email: string | null;
  people: readonly string[];
  canGive: boolean;
  given: string[];
  onGiven: (next: string[]) => void;
  /** Null when no provider is to be created for this plan (one exists, or the person may not, or edits wait). */
  offer: PlanOffer | null;
  ticked: string[];
  onTicked: (next: string[]) => void;
  /** Refusals of what Finish sent, in the service's words. */
  errors: unknown[];
}) {
  const t = useLocalize();
  const plan = t(SERVICE_NAME[service]);
  const found = offer?.state === 'found' ? offer.models : [];
  const turnedOn = found.filter((model) => ticked.includes(model.id));
  const changes: string[] = [];
  if (canGive) {
    changes.push(
      given.length > 0
        ? t('com_tenant_settings_adddialog_change_given', { names: given.join(', ') })
        : t('com_tenant_settings_adddialog_change_given_nobody'),
    );
  }
  if (turnedOn.length > 0) {
    changes.push(
      t('com_tenant_settings_adddialog_change_models', { count: turnedOn.length, plan }),
      t('com_tenant_settings_models_restart'),
    );
  }
  if (changes.length === 0) changes.push(t('com_tenant_settings_adddialog_change_none'));

  return (
    <div className="flex flex-col gap-3">
      <Callout tone="ok" role="status">
        <span className="flex items-start gap-2">
          <CircleCheck aria-hidden="true" className="text-status-success mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {email
              ? t('com_tenant_settings_adddialog_works_email', { plan, email })
              : t('com_tenant_settings_adddialog_works', { plan })}
          </span>
        </span>
      </Callout>

      {offer?.state === 'loading' ? (
        <p role="status" className="flex items-center gap-2 text-sm">
          <InlineMark />
          {t('com_tenant_settings_adddialog_plan_reading', { plan })}
        </p>
      ) : null}
      {offer?.state === 'failed' ? (
        <Callout tone="warn">
          {t('com_tenant_settings_adddialog_plan_failed', {
            reason: t(readCodeKey(offer.code)),
          })}
        </Callout>
      ) : null}
      {offer?.state === 'found' && found.length === 0 ? (
        <Callout tone="info">{t('com_tenant_settings_adddialog_plan_empty', { plan })}</Callout>
      ) : null}
      {offer?.state === 'found' && found.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium">
            {t('com_tenant_settings_adddialog_plan_models_title', { plan })}
          </p>
          <p className="text-text-secondary text-xs">
            {t('com_tenant_settings_adddialog_plan_found', { count: found.length })}
          </p>
          <div className="max-h-64 overflow-y-auto">
            <Checklist
              legend={t('com_tenant_settings_adddialog_plan_models_legend', { plan })}
              options={found.map((model) => ({
                value: model.id,
                label: model.label && model.label !== model.id ? model.label : model.id,
                hint: model.label && model.label !== model.id ? model.id : undefined,
              }))}
              value={ticked}
              onChange={onTicked}
            />
          </div>
          {ticked.length === 0 ? (
            <p className="text-text-secondary text-xs">
              {t('com_tenant_settings_adddialog_plan_none_ticked')}
            </p>
          ) : null}
        </div>
      ) : null}

      <PeoplePicker
        people={people}
        value={given}
        onChange={onGiven}
        disabled={!canGive}
        denied={t('com_tenant_settings_adddialog_give_denied')}
      />

      <div className="flex flex-col gap-1">
        <p className="text-sm font-medium">{t('com_tenant_settings_adddialog_change_title')}</p>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {changes.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>

      {errors.map((error, at) => (
        <Callout key={at} tone="error">
          {problemText(error) || t('com_tenant_settings_error')}
        </Callout>
      ))}
    </div>
  );
}
