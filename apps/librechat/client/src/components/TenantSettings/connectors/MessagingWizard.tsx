import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useLocalize } from '~/hooks';
import { Loading } from '~/components/Loading';
import { Wizard } from '../Wizard';
import type { Primary } from '../Wizard';
import { Callout } from '../ui';
import { problemText, useJob } from '../useTenantSettings';
import type { SettingsState } from '../types';
import { LINKED_KEY, addAccount, useLinkedAccounts } from '../useLinkedAccounts';
import { saveTelegramKey } from '../useLinkFlow';
import { LinkAccountDialog } from '../linked/LinkAccountDialog';
import { TelegramKey } from '../linked/LinkSteps';
import { choosePatch } from './googleOps';
import { CatalogStep } from './wizard/CatalogStep';
import { AddStep, Subject } from './wizard/steps';
import { useCatalog } from './wizard/api';
import type { CatalogEntry } from './wizard/api';
import { linesOf, pick, useWizardParams } from './wizard/common';

const STEPS = ['choose', 'add', 'link'] as const;
type Step = (typeof STEPS)[number];

const LABELS = {
  choose: 'com_tenant_settings_cw_step_choose',
  add: 'com_tenant_settings_cw_step_add',
  link: 'com_tenant_settings_mw_step_link',
} as const;

const HEADINGS = {
  choose: 'com_tenant_settings_cw_head_choose',
  add: 'com_tenant_settings_cw_head_add',
  link: 'com_tenant_settings_mw_head_link',
} as const;

/**
 * The wizard of a person's own WhatsApp or Telegram account, the connector wizard whose catalog entry is `messaging`: Choose, Add, Link.
 * Each person has one account of each kind, so a card of a kind they hold reads "Added" and is not picked again. Add sends one request, which adds the
 * person's own server on their voices and starts the job that runs it; the Link step opens the dialog that links it once the job is done, and closing
 * the dialog leaves the wizard. Telegram needs the installation's one application (API id and hash): while it is missing an administrator saves it
 * here and anyone else is told to ask one. The place is in the address (`add=supported&step=link&catalog=telegram&server=telegram-ann&job=...`).
 */
export function MessagingWizard({
  state,
  lang,
  onByAddress,
  onJob,
}: {
  state: SettingsState;
  lang: string;
  /** The person may also add by address: the catalog's last card goes there. */
  onByAddress?: () => void;
  /** Follows a job the wizard did not start in its own page: the page's foot. */
  onJob?: (id: string) => void;
}) {
  const localize = useLocalize();
  const { params, patch, leave } = useWizardParams();
  const client = useQueryClient();
  const catalog = useCatalog(true);
  const linked = useLinkedAccounts();
  const [failure, setFailure] = useState<string | null>(null);
  const [keySaving, setKeySaving] = useState(false);
  const [keyError, setKeyError] = useState<unknown>(null);
  const [keySaved, setKeySaved] = useState(false);

  const entries = catalog.data?.entries;
  const server = params.get('server') ?? '';
  const jobParam = params.get('job');
  const found: CatalogEntry | undefined =
    entries?.find((each) => each.id === params.get('catalog')) ??
    (server === '' ? undefined : entries?.find((each) => each.added.includes(server)));
  const entry = found?.auth.kind === 'messaging' ? found : undefined;
  const auth = found?.auth.kind === 'messaging' ? found.auth : undefined;
  const kind = auth?.hosted === 'openwa' ? 'whatsapp' : 'telegram';
  const name = entry?.name ?? '';

  const applied = server !== '' && jobParam !== null;
  const jobQuery = useJob(jobParam !== null && jobParam !== 'none' ? jobParam : null);
  const jobDone = jobParam === null || jobParam === 'none' || jobQuery.data?.status === 'done';

  // The list is read again once the job that runs the account is done, so the Link step finds it as the service reports it.
  useEffect(() => {
    if (applied && jobDone) void client.invalidateQueries(['tenant-settings']);
  }, [applied, jobDone, client]);

  const telegram = linked.data?.telegram;
  const needsKey = auth?.hosted === 'telegram' && telegram?.needsKey === true;
  const mayAdd = linked.data?.may.add[kind] === true;

  const asked: Step = STEPS.find((id) => id === params.get('step')) ?? 'choose';
  let step: Step = asked;
  if (!entry || catalog.isLoading) step = 'choose';
  else if (asked === 'link' && !applied) step = 'add';
  const index = STEPS.indexOf(step);
  const go = (id: Step) => {
    setFailure(null);
    patch({ step: id });
  };

  const add = useMutation(() => addAccount(kind), {
    onSuccess: (answer) => {
      setFailure(null);
      patch({ server: answer.account.server, job: answer.job?.id ?? 'none' });
      void client.invalidateQueries(['tenant-settings']);
    },
    onError: (error) => setFailure(problemText(error) || localize('com_tenant_settings_error')),
  });

  const saveKey = (apiId: string, apiHash: string) => {
    setKeySaving(true);
    setKeyError(null);
    saveTelegramKey(apiId, apiHash)
      .then((saved) => {
        setKeySaved(true);
        onJob?.(saved.job.id);
        void client.invalidateQueries(LINKED_KEY);
      })
      .catch(setKeyError)
      .finally(() => setKeySaving(false));
  };

  const subject = entry ? (
    <Subject
      logo={{ kind: 'catalog', id: entry.id }}
      name={name}
      hue={entry.id}
      detail={localize('com_tenant_settings_mw_detail')}
    />
  ) : null;

  const addBody = () => {
    if (!entry || !auth) return null;
    const sentences = [
      localize('com_tenant_settings_mw_add_adds', { name }),
      localize('com_connections_add_mine'),
      localize('com_tenant_settings_mw_access', { access: pick(entry.access, lang) }),
      ...linesOf(auth.help, lang),
      localize('com_tenant_settings_mw_add_after'),
    ];
    let key: ReactNode = null;
    if (needsKey && !applied) {
      if (keySaved) {
        key = <Callout tone="info">{localize('com_tenant_settings_linked_key_starting')}</Callout>;
      } else if (telegram?.canSaveKey) {
        key = <TelegramKey canSave saving={keySaving} error={keyError} onSave={saveKey} />;
      } else {
        key = <Callout tone="warn">{localize('com_tenant_settings_mw_ask_admin')}</Callout>;
      }
    }
    return (
      <>
        {key}
        <AddStep
          subject={subject}
          sentences={sentences}
          job={jobParam}
          onRetry={(job) => patch({ job: job.id })}
          problem={failure}
          restart={false}
        />
      </>
    );
  };

  const account = linked.data?.accounts.find((each) => each.mine && each.server === server);
  const linkBody = () => {
    if (linked.isLoading)
      return <Loading label={localize('com_tenant_settings_linked_starting')} />;
    if (!account) {
      return <Callout tone="error">{localize('com_tenant_settings_mw_missing')}</Callout>;
    }
    return (
      <>
        {subject}
        <p className="text-sm">{localize('com_tenant_settings_mw_link_sentence', { name })}</p>
        <LinkAccountDialog account={account} onClose={leave} onJob={onJob ?? (() => undefined)} />
      </>
    );
  };

  const body = () => {
    if (catalog.isLoading || step === 'choose') {
      return (
        <CatalogStep
          entries={entries}
          loading={catalog.isLoading}
          failed={catalog.isError}
          onRetry={() => void catalog.refetch()}
          chosen={entry?.id ?? null}
          onPick={(picked) => patch(choosePatch(picked, []))}
          lang={lang}
          byAddress={onByAddress}
          canKeys={state.ownKeys === true || state.capabilities.includes('credentials.write')}
        />
      );
    }
    return step === 'add' ? addBody() : linkBody();
  };

  const primary = ((): Primary | undefined => {
    if (step === 'add') {
      if (applied) {
        return {
          label: localize('com_tenant_settings_next'),
          onClick: () => go('link'),
          disabled: !jobDone,
        };
      }
      return {
        label: localize('com_tenant_settings_cw_add_do'),
        onClick: () => add.mutate(),
        disabled: !entry || !mayAdd || needsKey || add.isLoading,
        submit: true,
      };
    }
    if (step === 'link') {
      return { label: localize('com_tenant_settings_cw_finish'), onClick: leave, submit: true };
    }
    return undefined;
  })();

  return (
    <Wizard
      label={localize('com_tenant_settings_mw_label')}
      steps={STEPS.map((id) => ({ id, label: localize(LABELS[id]) }))}
      index={index}
      heading={localize(HEADINGS[step])}
      canNext={entry !== undefined}
      busy={add.isLoading}
      primary={primary}
      canBack={!applied}
      cancelLabel={applied ? localize('com_tenant_settings_cw_close') : undefined}
      onBack={() => go(STEPS[Math.max(index - 1, 0)])}
      onNext={() => go(STEPS[Math.min(index + 1, STEPS.length - 1)])}
      onCancel={leave}
    >
      {body()}
    </Wizard>
  );
}
