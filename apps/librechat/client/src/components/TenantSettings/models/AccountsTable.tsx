import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ChevronDown,
  CircleCheck,
  Info,
  RotateCw,
  Trash2,
  TriangleAlert,
  UserRoundCheck,
} from 'lucide-react';
import { Button, EmptyState, StatusBadge } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import type { Look } from '~/components/Status/vocabulary';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn, formatAgo } from '~/utils';
import { STATES } from '../accounts/AccountRow';
import { RemoveAccountDialog } from '../accounts/RemoveAccountDialog';
import { SwitchAccounts } from '../accounts/SwitchAccounts';
import { ServiceMark } from '../accounts/ServiceMark';
import { accountName, hasOthers, sortAccounts } from '../accounts/ops';
import type { Account, AccountsAnswer } from '../accounts/types';
import { Callout } from '../ui';
import type { Staged } from '../ops';
import type { CredentialRow, ModelCatalog, ModelTestRecord, Path } from '../types';
import { LimitBar } from '../usage/UsageWindows';
import type { WindowReading } from '../usage/model';
import { PlanAccountPanel, ProviderPanel } from './AccountPanel';
import { providerModels } from './catalogOps';
import { Cell, Grid, GridRow } from './Grid';
import { GivenChips, GrantChips } from './GivenTo';
import { keyGrants } from './grants';
import { KIND_ICON, SERVICE_NAME, providerKindName } from './kindUi';
import { TESTABLE_KINDS, isKind } from './kinds';
import type { Service } from './kinds';
import { ModelTestOutcome, failureText, useProviderTest } from './TestResult';
import { credentialRow, keyChangedSinceTest, keyState, modelsOf, providersOf } from './ops';
import type { KeyState } from './ops';

type Config = Record<string, any>;

const KEY_CHIP: Record<KeyState, { look: Look; text: TranslationKeys }> = {
  set: { look: LOOK.done, text: 'com_tenant_settings_models_key_set' },
  unset: { look: LOOK.attention, text: 'com_tenant_settings_models_key_unset' },
  none: {
    look: { tone: 'neutral', icon: Info },
    text: 'com_tenant_settings_models_key_not_needed',
  },
};

const MANAGE = 'min-h-11 gap-1.5 text-sm font-medium text-text-primary';

type Query = {
  isLoading: boolean;
  isError: boolean;
  data?: AccountsAnswer;
  refetch: () => unknown;
};

/** A button that opens the row's panel. */
export function ManageButton({
  name,
  open,
  panel,
  onClick,
}: {
  name: string;
  open: boolean;
  panel: string;
  onClick: () => void;
}) {
  const t = useLocalize();
  return (
    <Button
      type="button"
      variant="outline"
      className={MANAGE}
      aria-expanded={open}
      aria-controls={panel}
      aria-label={t('com_tenant_settings_pool_manage_named', { name })}
      onClick={onClick}
    >
      {t('com_tenant_settings_pool_manage')}
      <ChevronDown
        aria-hidden="true"
        className={cn(
          'h-4 w-4 motion-safe:transition-transform motion-safe:duration-150',
          open && 'rotate-180',
        )}
      />
    </Button>
  );
}

/** What the panels of a row are given: everything the table was, so a panel can stage an edit and read the catalog. */
type RowProps = Pick<
  Props,
  | 'config'
  | 'staged'
  | 'catalog'
  | 'credentials'
  | 'lang'
  | 'revision'
  | 'canWrite'
  | 'canKeys'
  | 'canManage'
  | 'removeBlocked'
  | 'onChange'
  | 'onJob'
  | 'onRemoveProvider'
>;

/** One plan account: who it is, whether it works and how full its windows are, who uses it with which models, and what can be done. */
function PlanAccountRow({
  account,
  provider,
  showOwner,
  data,
  props,
  alerts,
  lang,
  onRemove,
  onSignInAgain,
}: {
  account: Account;
  /** The provider of the account's plan, when the installation has one: its models are the account's. */
  provider: Config | undefined;
  showOwner: boolean;
  data: AccountsAnswer | undefined;
  props: RowProps;
  alerts: number[];
  lang: string;
  onRemove: (account: Account) => void;
  onSignInAgain: (service: Service) => void;
}) {
  const t = useLocalize();
  const [open, setOpen] = useState(false);
  const panel = useId();
  const state = STATES[account.state];
  const name = accountName(account);
  const detail = account.email && account.email !== name ? account.email : null;
  let whose: string | null = null;
  if (account.mine) whose = t('com_ui_accounts_yours');
  else if (showOwner) {
    whose = account.owner
      ? t('com_ui_accounts_owner', { name: account.owner.name })
      : t('com_ui_accounts_unassigned');
  }
  const now = Date.now();
  return (
    <GridRow
      columns="accounts"
      testId={`account-${account.id}`}
      state={account.state}
      panelId={panel}
      panel={
        open ? (
          <PlanAccountPanel
            key={account.id}
            account={account}
            provider={provider}
            people={data?.people}
            roles={data?.roles}
            services={data?.serviceHolders}
            config={props.config}
            staged={props.staged}
            catalog={props.catalog}
            lang={props.lang}
            canWrite={props.canWrite}
            canManage={props.canManage}
            onChange={props.onChange}
            onDone={() => setOpen(false)}
          />
        ) : null
      }
    >
      <Cell>
        <div className="flex items-start gap-3">
          <ServiceMark service={account.service} />
          <div className="min-w-0">
            <p className="text-text-primary truncate text-sm font-semibold" title={name}>
              {name}
            </p>
            {/* An email is cut with an ellipsis and whole on hover, never broken mid-word. */}
            <p className="text-text-secondary flex min-w-0 text-xs">
              <span className="shrink-0">{t(SERVICE_NAME[account.service])}</span>
              {detail ? (
                <span className="min-w-0 truncate" title={detail}>
                  {` · ${detail}`}
                </span>
              ) : null}
            </p>
            {whose ? (
              <p
                className={cn(
                  'text-xs',
                  account.owner || account.mine
                    ? 'text-text-secondary'
                    : 'text-status-warning font-medium',
                )}
              >
                {whose}
              </p>
            ) : null}
          </div>
        </div>
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_state')}>
        <p className={cn('flex items-start gap-1.5 text-sm', state.text)}>
          <state.Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            <span className="font-medium">{t(state.label)}</span>
            {state.help ? <span className="text-text-secondary"> · {t(state.help)}</span> : null}
          </span>
        </p>
        {account.state === 'ok' && account.windows.length > 0 ? (
          <ul className="divide-border-light mt-1 divide-y">
            {account.windows.map((window) => (
              <LimitBar
                key={window.id}
                compact
                limit={{
                  id: window.id,
                  usedFraction: window.utilization,
                  resetsAt: window.resetsAt,
                }}
                alerts={alerts}
                lang={lang}
                now={now}
              />
            ))}
          </ul>
        ) : null}
        {account.state === 'ok' && account.windows.length === 0 ? (
          <p className="text-text-secondary mt-1 text-xs">{t('com_ui_accounts_no_windows')}</p>
        ) : null}
        {account.state === 'expired' || account.state === 'error' ? (
          <Button
            type="button"
            variant="outline"
            className="mt-2 min-h-11"
            onClick={() => onSignInAgain(account.service)}
          >
            <RotateCw aria-hidden="true" className="mr-2 h-4 w-4" />
            {t('com_ui_accounts_sign_in_again')}
          </Button>
        ) : null}
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_uses')}>
        {account.grants === undefined ? (
          <p className="text-text-secondary text-xs">{t('com_tenant_settings_pool_uses_hidden')}</p>
        ) : (
          <GrantChips
            grants={account.grants}
            listed={modelsOf(provider).map((model) => model.id)}
            empty="nobody"
            testId={`account-given-${account.id}`}
          />
        )}
      </Cell>
      <Cell actions>
        <ManageButton name={name} open={open} panel={panel} onClick={() => setOpen(!open)} />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="text-text-secondary h-11 w-11 shrink-0"
          aria-label={t('com_ui_accounts_remove_named', { name })}
          onClick={() => onRemove(account)}
        >
          <Trash2 aria-hidden="true" className="h-5 w-5" />
        </Button>
      </Cell>
    </GridRow>
  );
}

/** A plan the installation offers models of and nobody has connected an account to: nothing can be spent until one is. */
function EmptyPlanRow({
  provider,
  index,
  data,
  props,
  onConnect,
}: {
  provider: Config;
  index: number;
  data: AccountsAnswer | undefined;
  props: RowProps;
  onConnect: (service: Service) => void;
}) {
  const t = useLocalize();
  const [open, setOpen] = useState(false);
  const panel = useId();
  const service = provider.service as Service;
  const name = t(SERVICE_NAME[service]);
  return (
    <GridRow
      columns="accounts"
      testId={`plan-${String(provider.id)}`}
      panelId={panel}
      panel={
        open ? (
          <ProviderPanel
            provider={provider}
            index={index}
            credential={undefined}
            revision={props.revision}
            canKeys={props.canKeys}
            removeBlocked={props.removeBlocked}
            people={data?.people}
            config={props.config}
            staged={props.staged}
            catalog={props.catalog}
            lang={props.lang}
            canWrite={props.canWrite}
            canManage={props.canManage}
            onChange={props.onChange}
            onRemove={() => props.onRemoveProvider(String(provider.id))}
            onJob={props.onJob}
            onDone={() => setOpen(false)}
          />
        ) : null
      }
    >
      <Cell>
        <div className="flex items-start gap-3">
          <ServiceMark service={service} />
          <div className="min-w-0">
            <p className="text-text-primary truncate text-sm font-semibold" title={name}>
              {name}
            </p>
            <p className="text-text-secondary text-xs">
              {t('com_tenant_settings_models_count', { count: modelsOf(provider).length })}
            </p>
          </div>
        </div>
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_state')}>
        <p className="text-status-warning flex items-start gap-1.5 text-sm font-medium">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          {t('com_tenant_settings_pool_plan_no_account')}
        </p>
        <Button
          type="button"
          variant="outline"
          className="mt-2 min-h-11"
          onClick={() => onConnect(service)}
        >
          {t('com_tenant_settings_pool_plan_connect')}
        </Button>
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_uses')}>
        <GivenChips names={[]} empty={{ note: t('com_tenant_settings_pool_uses_no_account') }} />
      </Cell>
      <Cell actions>
        <ManageButton name={name} open={open} panel={panel} onClick={() => setOpen(!open)} />
      </Cell>
    </GridRow>
  );
}

/** One key (or the installation's gateway): its state, the last test, the gateway's windows, who uses it, and its panel. */
function KeyRow({
  provider,
  index,
  data,
  props,
  readings,
  alerts,
}: {
  provider: Config;
  index: number;
  data: AccountsAnswer | undefined;
  props: Props;
  readings: WindowReading[];
  alerts: number[];
}) {
  const t = useLocalize();
  const [open, setOpen] = useState(false);
  const panel = useId();
  const kind = isKind(provider.kind) ? provider.kind : null;
  const Icon = kind ? KIND_ICON[kind] : Info;
  const name = String(provider.label);
  const lastTest: ModelTestRecord | undefined = props.modelTests?.[String(provider.id)];
  const test = useProviderTest(String(provider.id));
  const state = keyState(provider, props.credentials);
  const chip = KEY_CHIP[state];
  const row = credentialRow(provider, props.credentials);
  const changed = keyChangedSinceTest(row, lastTest);
  const testable = kind !== null && TESTABLE_KINDS.includes(kind);
  const now = Date.now();
  const tested = lastTest ? formatAgo(lastTest.at, props.lang) : null;
  const grants = keyGrants(props.config, props.staged, index);
  const listed = providerModels(props.config, props.staged, index, provider).map((m) => m.id);

  let lastLine: ReactNode = t('com_tenant_settings_models_last_never');
  if (!testable) lastLine = t('com_tenant_settings_models_test_never_here');
  else if (lastTest?.ok) {
    lastLine = (
      <>
        <CircleCheck aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        <span>
          {t('com_tenant_settings_models_last_ok', { age: tested ?? '' })}
          {lastTest.latencyMs !== undefined
            ? `, ${t('com_tenant_settings_models_last_ms', { ms: Math.round(lastTest.latencyMs) })}`
            : ''}
        </span>
      </>
    );
  } else if (lastTest) {
    lastLine = (
      <>
        <TriangleAlert aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        <span>
          {t('com_tenant_settings_models_last_failed', {
            age: tested ?? '',
            reason: failureText(t, lastTest.code, undefined),
          })}
        </span>
      </>
    );
  }
  const mine = readings.filter(
    (reading) =>
      reading.kind === 'omp-gateway' &&
      (reading.providerId === String(provider.id) || provider.kind === 'omp-gateway'),
  );

  return (
    <GridRow
      columns="accounts"
      testId={`provider-${String(provider.id)}`}
      panelId={panel}
      panel={
        open ? (
          <ProviderPanel
            provider={provider}
            index={index}
            credential={row}
            revision={props.revision}
            canKeys={props.canKeys}
            removeBlocked={props.removeBlocked}
            people={data?.people}
            config={props.config}
            staged={props.staged}
            catalog={props.catalog}
            lang={props.lang}
            canWrite={props.canWrite}
            canManage={props.canManage}
            onChange={props.onChange}
            onRemove={() => props.onRemoveProvider(String(provider.id))}
            onJob={props.onJob}
            onDone={() => setOpen(false)}
          />
        ) : null
      }
    >
      <Cell>
        <div className="flex items-start gap-3">
          <Icon aria-hidden="true" className="text-text-secondary mt-0.5 h-5 w-5 shrink-0" />
          <div className="min-w-0">
            <p className="text-text-primary text-sm font-semibold break-words">{name}</p>
            <p className="text-text-secondary text-xs break-words">
              {kind === null ? String(provider.kind) : t(providerKindName(kind, provider.service))}
              {' · '}
              {t('com_tenant_settings_models_count', { count: modelsOf(provider).length })}
            </p>
          </div>
        </div>
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_state')}>
        <StatusBadge {...chip.look} label={t(chip.text)} />
        <p className="text-text-secondary mt-1 flex flex-wrap items-center gap-x-1.5 text-xs">
          {lastLine}
        </p>
        {changed ? (
          <p className="mt-0.5 flex items-center gap-1.5 text-xs font-medium">
            <TriangleAlert
              aria-hidden="true"
              className="text-status-warning h-3.5 w-3.5 shrink-0"
            />
            {t('com_tenant_settings_models_key_changed')}
          </p>
        ) : null}
        {test.verdict ? (
          <div className="mt-1">
            <ModelTestOutcome verdict={test.verdict} />
          </div>
        ) : null}
        {mine.map((reading) => (
          <ul key={reading.providerId} className="divide-border-light mt-1 divide-y">
            {reading.limits.map((limit) => (
              <LimitBar
                key={limit.id}
                compact
                limit={limit}
                alerts={alerts}
                lang={props.lang}
                now={now}
              />
            ))}
          </ul>
        ))}
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_uses')}>
        <GrantChips
          grants={grants}
          listed={listed}
          empty={{ note: t('com_tenant_settings_pool_given_admins') }}
          note={t('com_tenant_settings_pool_uses_admins')}
          testId={`provider-given-${String(provider.id)}`}
        />
      </Cell>
      <Cell actions>
        {testable ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            loading={test.busy}
            disabled={!props.canWrite}
            aria-label={t('com_tenant_settings_models_test_label', { name })}
            onClick={() => test.run()}
          >
            {test.busy
              ? t('com_tenant_settings_models_test_busy')
              : t('com_tenant_settings_models_test')}
          </Button>
        ) : null}
        <ManageButton name={name} open={open} panel={panel} onClick={() => setOpen(!open)} />
      </Cell>
    </GridRow>
  );
}

/** A person's spending allowance: the installation's, read by the guard, and only said here. */
function AllowanceRow({
  reading,
  alerts,
  lang,
}: {
  reading: WindowReading;
  alerts: number[];
  lang: string;
}) {
  const t = useLocalize();
  const now = Date.now();
  const who = reading.who ?? t('com_ui_usage_shared');
  return (
    <GridRow columns="accounts" testId={`allowance-${reading.userId ?? who}`}>
      <Cell>
        <p className="text-text-primary text-sm font-semibold">
          {t('com_tenant_settings_pool_allowance')}
        </p>
        <p className="text-text-secondary text-xs break-words">
          {t('com_tenant_settings_pool_allowance_help')}
        </p>
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_state')}>
        <ul className="divide-border-light divide-y">
          {reading.limits.map((limit) => (
            <LimitBar key={limit.id} compact limit={limit} alerts={alerts} lang={lang} now={now} />
          ))}
        </ul>
      </Cell>
      <Cell label={t('com_tenant_settings_pool_col_uses')}>
        <GivenChips names={[who]} empty="nobody" />
      </Cell>
      <Cell>{null}</Cell>
    </GridRow>
  );
}

type Props = {
  accounts: Query;
  /** The head has a subscription proxy at all: without one plans are not part of the table. */
  proxyEnabled: boolean;
  config: Config;
  staged: Staged;
  /** What each provider lists (`state.modelCatalog`): the models of an account's panel are drawn from it. */
  catalog: ModelCatalog | undefined;
  credentials: CredentialRow[];
  modelTests: Record<string, ModelTestRecord> | undefined;
  lang: string;
  revision: string;
  canWrite: boolean;
  canKeys: boolean;
  /** `users.manage`: who uses an account or a key. */
  canManage: boolean;
  /** What a window is judged against: the installation's alerts. */
  alerts: number[];
  /** The guard's readings of what the proxy does not answer: the gateway's credential and the allowances. */
  readings: WindowReading[];
  /** Unsaved edits are waiting: removing a provider is sent at once. */
  removeBlocked: boolean;
  onChange: (path: Path, value: unknown) => void;
  onJob: (id: string) => void;
  /** Open the add dialog, on a plan when it is the plan to sign in to again. */
  onAdd: (plan?: Service) => void;
  onRemoveProvider: (id: string) => void;
  /** The one Add button, drawn again in the guided empty state. */
  addButton: ReactNode;
};

/**
 * Accounts and keys (LOR-725, LOR-835): every plan account and every key the assistant spends, one row each, with what it is called, what
 * state it is in, how full its windows are (the one place a window's percentage is drawn), and who uses it with which models. Manage opens
 * the account: its name, the grid of people and roles by models, and the models of its provider. A provider is never a level: it appears
 * here only as the key behind it, as the models of a plan account's panel, or, for a plan, as a row of its own while no account is
 * connected.
 */
export function AccountsTable(props: Props) {
  const t = useLocalize();
  const { accounts, config } = props;
  const [removing, setRemoving] = useState<Account | null>(null);
  const data = accounts.data;
  const providers = providersOf(config);
  const planProviders = providers
    .map((provider, index) => ({ provider, index }))
    .filter(({ provider }) => provider.kind === 'subscription');
  const keyProviders = providers
    .map((provider, index) => ({ provider, index }))
    .filter(({ provider }) => provider.kind !== 'subscription');
  const list = data ? sortAccounts(data.accounts) : [];
  const showOwner = data?.people !== undefined && hasOthers(data);
  const allowances = props.readings.filter((reading) => reading.kind === 'api-key');
  const waiting = props.proxyEnabled && accounts.isLoading;
  const emptyPlans = data
    ? planProviders.filter(
        ({ provider }) => !data.accounts.some((account) => account.service === provider.service),
      )
    : [];
  const rows = list.length + emptyPlans.length + keyProviders.length + allowances.length;

  return (
    <div className="flex flex-col gap-3" data-testid="accounts-table">
      {props.proxyEnabled && data?.proxy.state === 'off' ? (
        <Callout tone="warn">{t('com_ui_accounts_proxy_off')}</Callout>
      ) : null}
      {props.proxyEnabled && data?.proxy.state === 'down' ? (
        <Callout tone="error" role="alert">
          {t('com_ui_accounts_proxy_down')}
        </Callout>
      ) : null}
      {props.proxyEnabled && accounts.isError ? (
        <Callout tone="error" role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span>{t('com_ui_accounts_unavailable')}</span>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => accounts.refetch()}
          >
            {t('com_ui_retry')}
          </Button>
        </Callout>
      ) : null}

      {rows === 0 && !waiting ? (
        <EmptyState
          icon={UserRoundCheck}
          title={t('com_tenant_settings_pool_empty_title')}
          description={t('com_tenant_settings_pool_empty')}
          action={props.addButton}
        />
      ) : (
        <Grid
          label={t('com_tenant_settings_pool_accounts_title')}
          columns="accounts"
          testId="accounts-grid"
          headers={[
            { id: 'account', label: t('com_tenant_settings_pool_col_account') },
            { id: 'state', label: t('com_tenant_settings_pool_col_state') },
            { id: 'uses', label: t('com_tenant_settings_pool_col_uses') },
            { id: 'actions', label: t('com_tenant_settings_pool_col_actions') },
          ]}
        >
          {list.map((account) => (
            <PlanAccountRow
              key={account.id}
              account={account}
              provider={
                planProviders.find(({ provider }) => provider.service === account.service)?.provider
              }
              showOwner={showOwner}
              data={data}
              props={props}
              alerts={props.alerts}
              lang={props.lang}
              onRemove={setRemoving}
              onSignInAgain={(service) => props.onAdd(service)}
            />
          ))}
          {emptyPlans.map(({ provider, index }) => (
            <EmptyPlanRow
              key={String(provider.id)}
              provider={provider}
              index={index}
              data={data}
              props={props}
              onConnect={(service) => props.onAdd(service)}
            />
          ))}
          {keyProviders.map(({ provider, index }) => (
            <KeyRow
              key={String(provider.id)}
              provider={provider}
              index={index}
              data={data}
              props={props}
              readings={props.readings}
              alerts={props.alerts}
            />
          ))}
          {allowances.map((reading) => (
            <AllowanceRow
              key={`${reading.userId ?? reading.who ?? ''}`}
              reading={reading}
              alerts={props.alerts}
              lang={props.lang}
            />
          ))}
        </Grid>
      )}
      <SwitchAccounts accounts={list} />
      <p className="text-text-secondary text-xs">{t('com_ui_accounts_note')}</p>
      {removing ? (
        <RemoveAccountDialog account={removing} onClose={() => setRemoving(null)} />
      ) : null}
    </div>
  );
}
