import { useEffect, useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { sameList } from '../accounts/ops';
import { DoneFooter, PasteFooter, SignInDone, SignInPaste } from '../accounts/SignInSteps';
import { useAccountAccess, useAccounts } from '../accounts/useAccounts';
import { useSignIn } from '../accounts/useSignIn';
import type { SettingsState } from '../types';
import { Callout, SAVE, StepButtons, StepDialog } from '../ui';
import { problemText, usePlanModels, useSaveChange } from '../useTenantSettings';
import { AddPlanDone } from './AddPlanDone';
import type { PlanOffer } from './AddPlanDone';
import { KeyDetails, KeyReview } from './AddKeySteps';
import { whoKind, withPeople } from './grants';
import type { KindOption, Service } from './kinds';
import { KindCards } from './KindCards';
import type { ProxyOffer } from './KindCards';
import { SERVICE_NAME } from './kindUi';
import {
  buildAddProviderRequest,
  newCredentialRef,
  providerIdFor,
  providersOf,
  refOf,
  withRoleModels,
} from './ops';
import { useKeyDraft } from './useKeyDraft';

export type AddDialogProps = {
  state: SettingsState;
  /** credentials.write */
  canKeys: boolean;
  /** users.manage: may give accounts and models to people and roles. */
  canGive: boolean;
  /** settings.write: may create the provider of a plan. */
  canWrite: boolean;
  /** Emails an administrator can give an account to (accounts answer `people`); may be empty. */
  people: readonly string[] | undefined;
  /** Where the subscription proxy is: plan cards are offered only when 'up'; 'absent' (no proxy at all) hides them. */
  proxy: ProxyOffer;
  /** Unsaved edits are waiting: a key and a new provider are sent at once and would move the revision under them. */
  blocked: boolean;
  /** 'sign in again' on an expired account opens straight on that plan's sign-in. */
  initialPlan?: Service;
  onClose: () => void;
  onJob: (id: string) => void;
};

const STEPS_PLAN = ['pick', 'sign', 'done'] as const;
const STEPS_KEY = ['pick', 'key', 'review'] as const;

/**
 * The area's one Add: one dialog of three steps for everything that can be connected. What (cards: the two plans, then the keys), then
 * sign in (open the plan's page and paste the address it ends on, on the one step) or paste the key (typed once, never rendered back,
 * with a Test), then done: a plan says it works and is given to people (nobody to start with, amber), a key turns models on and gives
 * them to roles. A key is sent as one change with the provider, the credential's value and the roles' lists; a plan account is connected
 * at once and a provider is created for it only when the person ticked a model of it. The last step says in words what will change.
 */
export function AddDialog({
  state,
  canKeys,
  canGive,
  canWrite,
  people,
  proxy,
  blocked,
  initialPlan,
  onClose,
  onJob,
}: AddDialogProps) {
  const t = useLocalize();
  const save = useSaveChange();
  const give = useAccountAccess();
  const signIn = useSignIn();
  const accounts = useAccounts(proxy !== 'absent');
  const providers = providersOf(state.config);

  const [step, setStep] = useState(0);
  const [choice, setChoice] = useState<KindOption | null>(
    initialPlan ? { kind: 'subscription', service: initialPlan } : null,
  );
  const service = choice?.service ?? null;
  const kind = choice && choice.kind !== 'subscription' ? choice.kind : null;
  const draft = useKeyDraft({ kind, providers, canKeys });
  const [given, setGiven] = useState<string[]>([]);
  const [ticked, setTicked] = useState<string[]>([]);

  const close = () => {
    signIn.leave();
    onClose();
  };

  // "Sign in again" opens straight on the plan's sign-in: the sign-in starts once, as the dialog opens.
  const started = useRef(false);
  useEffect(() => {
    if (initialPlan && proxy === 'up' && !started.current) {
      started.current = true;
      signIn.begin(initialPlan, () => setStep(1));
    }
    // Once, on the first render only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pick = (option: KindOption) => {
    setChoice(option);
    draft.choose(option);
  };

  // ---- a plan --------------------------------------------------------------------------------------------------------------
  const accountId = signIn.outcome?.status === 'ok' ? (signIn.outcome.accountId ?? null) : null;
  const account = accountId ? accounts.data?.accounts.find((a) => a.id === accountId) : undefined;
  const planHasProvider =
    service !== null &&
    providers.some((provider) => provider.kind === 'subscription' && provider.service === service);
  // The models of a plan are offered only where a provider of it may be made: none yet, nothing unsaved. A plan is a custom endpoint,
  // so no other provider excludes it.
  const wantsProvider =
    service !== null && signIn.finished && canWrite && !blocked && !planHasProvider;
  const read = usePlanModels(wantsProvider ? service : null);
  let offer: PlanOffer | null = null;
  if (wantsProvider) {
    if (read.isError || (read.data && !read.data.ok)) {
      offer = { state: 'failed', code: read.data && !read.data.ok ? read.data.code : undefined };
    } else if (read.data?.ok) offer = { state: 'found', models: read.data.models };
    else offer = { state: 'loading' };
  }

  const finishPlan = () => {
    if (service === null) return;
    const label = t(SERVICE_NAME[service]);
    const models =
      offer?.state === 'found'
        ? offer.models
            .filter((model) => ticked.includes(model.id))
            .map((model) => ({ id: model.id, label: model.label || model.id }))
        : [];
    const held = account?.grants;
    const heldPeople = held?.filter((grant) => whoKind(grant.who) !== 'role').map((g) => g.who);
    const toGive =
      canGive && accountId !== null && !(heldPeople !== undefined && sameList(given, heldPeople));
    const create = () => {
      if (models.length === 0) {
        close();
        return;
      }
      save.mutate(
        buildAddProviderRequest({
          kind: 'subscription',
          service,
          id: providerIdFor(
            'subscription',
            label,
            providers.map((provider) => String(provider.id)),
          ),
          label,
          models,
          ref: null,
          key: '',
          revision: state.revision,
        }),
        {
          onSuccess: (result) => {
            close();
            if (result.job) onJob(result.job.id);
          },
        },
      );
    };
    if (toGive) {
      give.mutate({ id: accountId, grants: withPeople(held, given) }, { onSuccess: create });
    } else create();
  };

  // ---- a key ---------------------------------------------------------------------------------------------------------------
  const addKey = () => {
    if (kind === null) return;
    const sent = draft.takeKey();
    const id = draft.id;
    const ref = draft.keyed ? newCredentialRef(id, state.config, state.credentials) : null;
    const request = buildAddProviderRequest({
      kind,
      id,
      label: draft.label,
      baseURL: draft.url,
      region: draft.region,
      models: draft.models,
      ref,
      key: sent,
      revision: state.revision,
    });
    const targets = canGive
      ? draft.roles.map((role) => (role === 'member' ? ('member' as const) : Number(role)))
      : [];
    save.mutate(
      withRoleModels(
        request,
        state.config,
        targets,
        draft.models.map((model) => refOf(id, model.id)),
      ),
      {
        onSuccess: (result) => {
          onClose();
          if (result.job) onJob(result.job.id);
        },
      },
    );
  };

  // ---- the steps -----------------------------------------------------------------------------------------------------------
  const steps = service ? STEPS_PLAN : STEPS_KEY;
  let content = (
    <div className="flex flex-col gap-3">
      <p className="text-text-secondary text-sm">{t('com_tenant_settings_adddialog_pick_help')}</p>
      <KindCards
        providers={providers}
        value={choice}
        proxy={proxy}
        blocked={blocked}
        canKeys={canKeys}
        onChange={pick}
      />
      {signIn.startError ? (
        <Callout tone="error">
          {problemText(signIn.startError) || t('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </div>
  );
  let footer = (
    <>
      <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={close}>
        {t('com_ui_cancel')}
      </Button>
      <Button
        type="button"
        className="min-h-11"
        disabled={choice === null || signIn.starting}
        onClick={() => {
          if (service) signIn.begin(service, () => setStep(1));
          else setStep(1);
        }}
      >
        {signIn.starting ? t('com_ui_accounts_starting') : t('com_tenant_settings_next')}
      </Button>
    </>
  );

  if (step > 0 && service) {
    if (step === 1) {
      content = <SignInPaste signIn={signIn} service={service} />;
      footer = (
        <PasteFooter
          signIn={signIn}
          onCancel={close}
          onBack={() => {
            signIn.leave();
            setStep(0);
          }}
          onSent={() => setStep(2)}
        />
      );
    } else {
      content = (
        <SignInDone
          signIn={signIn}
          service={service}
          ok={
            <AddPlanDone
              service={service}
              email={account?.email ?? null}
              people={people ?? []}
              canGive={canGive}
              given={given}
              onGiven={setGiven}
              offer={offer}
              ticked={ticked}
              onTicked={setTicked}
              errors={[give.error, save.error].filter(Boolean)}
            />
          }
        />
      );
      footer = (
        <DoneFooter
          signIn={signIn}
          service={service}
          onCancel={close}
          onKept={close}
          onRestarted={() => setStep(1)}
          finish={
            <Button
              type="button"
              className={SAVE}
              loading={give.isLoading || save.isLoading}
              onClick={finishPlan}
            >
              {t('com_tenant_settings_adddialog_finish')}
            </Button>
          }
        />
      );
    }
  } else if (step > 0 && kind) {
    const last = step === 2;
    content = last ? (
      <div className="flex flex-col gap-3">
        <KeyReview draft={draft} kind={kind} config={state.config} canGive={canGive} />
        {save.error ? (
          <Callout tone="error">
            {problemText(save.error) || t('com_tenant_settings_error')}
          </Callout>
        ) : null}
      </div>
    ) : (
      <KeyDetails draft={draft} kind={kind} canKeys={canKeys} />
    );
    footer = (
      <StepButtons
        step={step}
        last={last}
        canNext={last ? draft.detailsOk && draft.models.length > 0 : draft.detailsOk}
        busy={save.isLoading}
        onBack={() => setStep(step - 1)}
        onNext={() => setStep(step + 1)}
        onSave={addKey}
        onCancel={close}
        saveLabel={t('com_tenant_settings_adddialog_add')}
      />
    );
  }

  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={t('com_tenant_settings_adddialog_title')}
      stepTitle={t(`com_tenant_settings_adddialog_step_${steps[step]}`)}
      step={step}
      steps={steps.length}
      footer={footer}
    >
      {content}
    </StepDialog>
  );
}
