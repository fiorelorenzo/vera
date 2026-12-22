import { useId, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn } from '~/utils';
import { accountName } from '../accounts/ops';
import type { Account, AccountsAnswer } from '../accounts/types';
import { useAccountAccess } from '../accounts/useAccounts';
import type { Staged } from '../ops';
import type { ModelJob, Path } from '../types';
import { Callout, Checklist, ENTER, SAVE } from '../ui';
import { problemText } from '../useTenantSettings';
import { ManageButton } from './AccountsTable';
import { GivenChips } from './GivenTo';
import { ALL_MODELS } from './grants';
import { Cell, Grid, GridRow } from './Grid';
import { ModelPicker } from './ModelPicker';
import { useDefaultLabel } from './Defaults';
import { SERVICE_NAME as PLAN_NAME } from './kindUi';
import type { Service, ServiceId } from './kinds';
import {
  SERVICE_HELP,
  SERVICE_NAME,
  holdsAccounts,
  serviceHolder,
  serviceModelPath,
  serviceRows,
} from './services';
import type { AccountServiceId, Payer, ServiceRow } from './services';

type Config = Record<string, any>;

/** What the service stops doing while no account is given to it: said where the cause is. Titles never wait on an account. */
const STOPS: Record<AccountServiceId, TranslationKeys> = {
  skills: 'com_tenant_settings_services_none_skills',
  research: 'com_tenant_settings_services_none_research',
};

/** An account as a person tells it apart: its name, and its email when that is a different thing. */
const accountLabel = (account: Account): string => {
  const name = accountName(account);
  return account.email && account.email !== name ? `${name} (${account.email})` : name;
};

/**
 * The plan accounts that spend for one service: a tick per account of its plan, saved at once through the accounts' own access call (it
 * is a service call, not a staged edit, like the Manage panel of an account). Ticking adds a grant of every model to `service:<id>` on that
 * account and leaves everyone else on it as they were.
 */
function ServiceAccounts({
  id,
  plan,
  accounts,
  canGive,
  onDone,
}: {
  id: AccountServiceId;
  plan: Service;
  accounts: readonly Account[];
  canGive: boolean;
  onDone: () => void;
}) {
  const t = useLocalize();
  const give = useAccountAccess();
  const holder = serviceHolder(id);
  const mine = accounts.filter((account) => account.service === plan);
  const held = mine
    .filter((account) => account.grants?.some((grant) => grant.who === holder))
    .map((a) => a.id);
  const [chosen, setChosen] = useState<string[]>(held);
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const changed = mine.filter(
    (account) => chosen.includes(account.id) !== held.includes(account.id),
  );

  const save = async () => {
    setBusy(true);
    setFailure(null);
    try {
      for (const account of changed) {
        const others = (account.grants ?? []).filter((entry) => entry.who !== holder);
        await give.mutateAsync({
          id: account.id,
          grants: chosen.includes(account.id)
            ? [...others, { who: holder, models: [ALL_MODELS] }]
            : others,
        });
      }
      onDone();
    } catch (error) {
      setFailure(error);
      setBusy(false);
    }
  };

  return (
    <div className={cn('flex flex-col gap-2', ENTER)}>
      {!canGive ? (
        <Callout tone="info">{t('com_tenant_settings_models_roles_denied')}</Callout>
      ) : null}
      <Checklist
        legend={t('com_tenant_settings_services_manage_legend', { name: t(SERVICE_NAME[id]) })}
        help={t('com_tenant_settings_services_manage_help')}
        options={mine.map((account) => ({
          value: account.id,
          label: accountLabel(account),
          hint: t(PLAN_NAME[account.service]),
        }))}
        value={chosen}
        onChange={setChosen}
        disabled={!canGive}
        empty={t('com_tenant_settings_services_manage_empty')}
      />
      {chosen.length === 0 && mine.length > 0 ? (
        <Callout tone="warn">{t('com_tenant_settings_services_manage_none')}</Callout>
      ) : null}
      {failure ? (
        <Callout tone="error">{problemText(failure) || t('com_tenant_settings_error')}</Callout>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          className={SAVE}
          loading={busy}
          disabled={!canGive || changed.length === 0}
          onClick={save}
        >
          {t('com_tenant_settings_services_accounts_save')}
        </Button>
        <Button type="button" variant="outline" className="min-h-11" onClick={onDone}>
          {t('com_tenant_settings_models_done')}
        </Button>
      </div>
    </div>
  );
}

/** Who pays for a service, said in words: the provider's key, the accounts given to it, the person whose chat it is, or a warning. */
function PayerCell({ id, payer }: { id: ServiceId; payer: Payer }) {
  const t = useLocalize();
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
            testId={`service-accounts-${id}`}
          />
        </div>
      );
    case 'no_account':
      return (
        <div data-testid={`service-warning-${id}`}>
          <Callout tone="warn" className="flex items-start gap-1.5">
            <TriangleAlert
              aria-hidden="true"
              className="text-status-warning mt-0.5 h-4 w-4 shrink-0"
            />
            <span>
              <span className="block font-medium">
                {t('com_tenant_settings_services_pays_none', { plan: t(PLAN_NAME[payer.plan]) })}
              </span>
              {holdsAccounts(id) ? (
                <span className="text-text-secondary block">{t(STOPS[id])}</span>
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

function ServiceLine({
  row,
  config,
  answer,
  canWrite,
  canManage,
  onChange,
}: {
  row: ServiceRow;
  config: Config;
  answer: AccountsAnswer | undefined;
  canWrite: boolean;
  canManage: boolean;
  onChange: (path: Path, value: unknown) => void;
}) {
  const t = useLocalize();
  const defaultLabel = useDefaultLabel(config);
  const [open, setOpen] = useState(false);
  const panel = useId();
  const labelId = useId();
  const name = t(SERVICE_NAME[row.id]);
  const { payer } = row;
  /** The plan its model is on, when it is a plan: the one case Manage is for. */
  const plan =
    payer.kind === 'accounts' || payer.kind === 'no_account' || payer.kind === 'unknown'
      ? payer.plan
      : null;
  const stage = (ref: string | undefined) => onChange(serviceModelPath(row.id), ref);
  const id = row.id;
  const manageable = plan !== null && holdsAccounts(id);
  return (
    <GridRow
      columns="services"
      testId={`service-${row.id}`}
      panelId={panel}
      panel={
        open && manageable ? (
          <ServiceAccounts
            key={id}
            id={id}
            plan={plan}
            accounts={answer?.accounts ?? []}
            canGive={canManage && answer?.people !== undefined}
            onDone={() => setOpen(false)}
          />
        ) : null
      }
    >
      <Cell>
        <p id={labelId} className="text-text-primary text-sm font-semibold break-words">
          {name}
        </p>
        <p className="text-text-secondary text-xs break-words">{t(SERVICE_HELP[row.id])}</p>
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_model')}>
        <ModelPicker
          config={config}
          label={name}
          labelledBy={labelId}
          value={row.ref}
          disabled={!canWrite}
          groups={row.candidates}
          clearLabel={defaultLabel(row.fallback)}
          onClear={() => stage(undefined)}
          onChange={(ref) => stage(ref)}
        />
        {row.id === 'quickPrompts' ? (
          <p className="text-text-secondary mt-1.5 text-xs">
            {t('com_tenant_settings_services_quick_prompts_default')}
          </p>
        ) : null}
        {row.id === 'cards' ? (
          <p className="text-text-secondary mt-1.5 text-xs">
            {t('com_tenant_settings_services_cards_default')}
          </p>
        ) : null}
        {row.id === 'research' ? (
          <p className="text-text-secondary mt-1.5 text-xs">
            {t('com_tenant_settings_services_research_only')}
          </p>
        ) : null}
      </Cell>
      <Cell label={t('com_tenant_settings_services_col_pays')}>
        <PayerCell id={row.id} payer={payer} />
      </Cell>
      <Cell actions>
        {manageable ? (
          <ManageButton name={name} open={open} panel={panel} onClick={() => setOpen(!open)} />
        ) : null}
      </Cell>
    </GridRow>
  );
}

/**
 * The internal services: learned skills, web research, conversation titles, quick prompts and approval cards, one row each with the model it
 * runs on and who pays for it. A model on an API-key provider is paid with that provider's key; on a plan, with the plan accounts given
 * to the service (the Manage panel, saved at once); titles are made inside a person's turn, so that person pays. The model is staged
 * like every other edit and reviewed in the foot bar; a service with no chosen model runs on Vera's default.
 */
export function ServicesTable({
  config,
  staged,
  accounts,
  canWrite,
  canManage,
  jobs,
  onChange,
}: {
  config: Config;
  staged: Staged;
  /** The jobs as the service lists them: what a service with no chosen model runs on. */
  jobs?: readonly ModelJob[];
  /** What the accounts read answered; undefined while it is read, when there is no proxy, or when it failed. */
  accounts: AccountsAnswer | undefined;
  canWrite: boolean;
  /** `users.manage`: giving an account to a service. */
  canManage: boolean;
  onChange: (path: Path, value: unknown) => void;
}) {
  const t = useLocalize();
  const rows = serviceRows(config, staged, accounts, jobs);
  return (
    <div className="flex flex-col gap-3" data-testid="services-table">
      <Grid
        label={t('com_tenant_settings_pool_services_title')}
        columns="services"
        testId="services-grid"
        headers={[
          { id: 'service', label: t('com_tenant_settings_services_col_service') },
          { id: 'model', label: t('com_tenant_settings_pool_col_model') },
          { id: 'pays', label: t('com_tenant_settings_services_col_pays') },
          { id: 'actions', label: t('com_tenant_settings_pool_col_actions') },
        ]}
      >
        {rows.map((row) => (
          <ServiceLine
            key={row.id}
            row={row}
            config={config}
            answer={accounts}
            canWrite={canWrite}
            canManage={canManage}
            onChange={onChange}
          />
        ))}
      </Grid>
      <p className="text-text-secondary text-xs">{t('com_tenant_settings_services_note')}</p>
    </div>
  );
}
