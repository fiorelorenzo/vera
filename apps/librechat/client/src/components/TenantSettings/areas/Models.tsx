import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@librechat/client';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { ACCOUNT_ALERTS } from '../accounts/ops';
import { useAccounts } from '../accounts/useAccounts';
import { currentValue, stagedCount } from '../ops';
import { AreaIntro, AreaLoading, Block, Callout } from '../ui';
import UsageAlerts from '../usage/UsageAlerts';
import UsagePanel from '../usage/UsagePanel';
import { useUsageWindows } from '../usage/useUsage';
import { WINDOW_NAMES } from '../usage/UsageWindows';
import { AccountsTable } from '../models/AccountsTable';
import { AddDialog } from '../models/AddDialog';
import { ModelLimits } from '../models/Defaults';
import { useUseWords } from '../models/ModelsTable';
import { Preview } from '../models/Preview';
import { RemoveProviderDialog } from '../models/RemoveProviderDialog';
import { Strip } from '../models/Strip';
import { JobsTable } from '../models/JobsTable';
import { SERVICE_NAME } from '../models/kindUi';
import { HOLDER_NAME } from '../models/services';
import type { Service } from '../models/kinds';
import { SECTIONS, anchorOf, attentionOf, isSection } from '../models/pool';
import type { Section } from '../models/pool';
import type { AreaProps } from './types';

const SECTION_TITLE = {
  accounts: 'com_tenant_settings_pool_accounts_title',
  services: 'com_tenant_settings_pool_services_title',
  spend: 'com_tenant_settings_pool_spend_title',
} as const;

/** Jump to a part of the page: smoothly unless the person asked for less motion. */
function jump(section: Section) {
  const target = document.getElementById(anchorOf(section));
  if (!target || typeof target.scrollIntoView !== 'function') return;
  const reduce =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
}

/**
 * Models and accounts: the one place the assistant's spending is looked after. At the top, "what does this
 * person see?" reads a chosen person's model picker (administrators only). The strip says what needs the administrator; three tables
 * follow, each a list of one kind of thing: accounts and keys (with their windows, their models and who uses them with which models),
 * every job that calls a model (with the model it is on and who pays for it), and spend. Who has which model is the account's
 * own panel, never a table of models apart. A window's percentage, a time to reset, a cost and a count of tokens each has one home (the
 * account's row, the spend table); anywhere else they are a state in words and a way to that home. Everything that is not a sign-in or a
 * key is staged and reviewed in the foot bar; a sign-in, a key and a person's access to an account are made at once.
 */
export default function Models(p: AreaProps) {
  const t = useLocalize();
  const { data: startup } = useGetStartupConfig();
  const proxyEnabled = startup?.subscriptionProxyEnabled === true;
  /** With memory on, the same read tells an administrator whose memory waits, also where there is no plan to read. */
  const remembers =
    (p.state.config as { features?: { memory?: boolean } }).features?.memory === true;
  const accounts = useAccounts(proxyEnabled || remembers);
  const windows = useUsageWindows('all');
  const usesWords = useUseWords();
  const [adding, setAdding] = useState<{ plan?: Service } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  /* The job of preparing a person's own agent is listed only where the head offers own agents. */
  const jobs = p.state.modelJobs?.filter(
    (job) => job.id !== 'agentDraft' || startup?.ownAgents === true,
  );
  const canKeys = p.state.capabilities.includes('credentials.write');
  const canManage = p.state.capabilities.includes('users.manage');
  /** Only an administrator's answer lists the people. */
  const people = accounts.data?.people;
  /** A dialog that saves at once moves the revision and the list indexes under any edit still waiting to be saved. */
  const waiting = stagedCount(p.staged) > 0;
  const held = currentValue(p.state.config, p.staged, ['spend', 'alerts']);
  const alerts =
    Array.isArray(held) && held.length > 0
      ? (held as number[])
      : (windows.data?.alerts ?? [...ACCOUNT_ALERTS]);
  const readings = windows.data?.readings ?? [];

  const items = attentionOf({
    config: p.state.config,
    staged: p.staged,
    credentials: p.state.credentials,
    modelTests: p.state.modelTests,
    catalog: p.state.modelCatalog,
    jobs,
    accounts: accounts.data,
    alerts,
    words: {
      plan: (service) => t(SERVICE_NAME[service]),
      window: (id) => (WINDOW_NAMES[id] ? t(WINDOW_NAMES[id]) : id),
      uses: usesWords,
      service: (id) => t(HOLDER_NAME[id]),
    },
  });
  const ready = !(proxyEnabled && accounts.isLoading);

  // An old address (`?area=accounts`, `?area=usage`) opens this area on its own part.
  const asked = p.section;
  useEffect(() => {
    if (isSection(asked) && ready) jump(asked);
  }, [asked, ready]);

  let proxy: 'up' | 'down' | 'off' | 'absent' = 'up';
  if (!proxyEnabled) proxy = 'absent';
  else if (accounts.isError) proxy = 'down';
  else if (accounts.data) proxy = accounts.data.proxy.state;
  const canAdd = proxyEnabled || (p.canWrite && canKeys);

  const addButton = (
    <Button type="button" className="min-h-11" disabled={!canAdd} onClick={() => setAdding({})}>
      <Plus aria-hidden="true" className="mr-2 h-4 w-4" />
      {t('com_tenant_settings_pool_add')}
    </Button>
  );
  const common = {
    config: p.state.config,
    staged: p.staged,
    canWrite: p.canWrite,
    lang: p.lang,
    onChange: p.onChange,
  };
  const section = (id: Section, help: string, body: ReactNode, action?: ReactNode) => (
    <div id={anchorOf(id)} className="mt-8 scroll-mt-24">
      <Block title={t(SECTION_TITLE[id])} help={help} action={action}>
        {body}
      </Block>
    </div>
  );

  // One mark while the accounts and the coding agents are read; the parts below draw their content, never a mark of their own.
  if (!ready) return <AreaLoading />;

  return (
    <div>
      <AreaIntro
        title={t('com_tenant_settings_area_models')}
        text={t('com_tenant_settings_pool_intro')}
        action={addButton}
      />

      {!p.canWrite ? (
        <Callout tone="info" className="mb-4">
          {t('com_tenant_settings_models_need_write')}
        </Callout>
      ) : null}

      {canManage && people && people.length > 0 ? (
        <div className="mb-6">
          <Preview people={people} />
        </div>
      ) : null}

      <Strip items={items} onGo={jump} />

      <nav aria-label={t('com_tenant_settings_pool_jump')} className="mb-2 flex flex-wrap gap-2">
        {SECTIONS.map((id) => (
          <Button
            key={id}
            type="button"
            variant="outline"
            className="min-h-11 rounded-full text-sm"
            onClick={() => jump(id)}
          >
            {t(SECTION_TITLE[id])}
          </Button>
        ))}
      </nav>

      {section(
        'accounts',
        t('com_tenant_settings_pool_accounts_help'),
        <>
          <AccountsTable
            accounts={accounts}
            proxyEnabled={proxyEnabled}
            config={p.state.config}
            staged={p.staged}
            catalog={p.state.modelCatalog}
            jobs={jobs}
            credentials={p.state.credentials}
            modelTests={p.state.modelTests}
            lang={p.lang}
            revision={p.state.revision}
            canWrite={p.canWrite}
            canKeys={canKeys}
            canManage={canManage}
            alerts={alerts}
            readings={readings}
            removeBlocked={waiting}
            onChange={p.onChange}
            onJob={p.onJob}
            onAdd={(plan) => setAdding({ plan })}
            onRemoveProvider={setRemoving}
            addButton={addButton}
          />
          <h4 className="mt-6 mb-2 text-sm font-semibold">
            {t('com_tenant_settings_pool_limits_title')}
          </h4>
          <ModelLimits {...common} />
        </>,
      )}

      {section(
        'services',
        t('com_tenant_settings_pool_services_help'),
        <JobsTable
          config={p.state.config}
          staged={p.staged}
          accounts={accounts.data}
          jobs={jobs ?? []}
          lang={p.lang}
          canWrite={p.canWrite}
          canManage={canManage}
          onChange={p.onChange}
        />,
      )}

      {section(
        'spend',
        t('com_tenant_settings_pool_spend_help'),
        <div className="flex flex-col gap-6">
          <UsagePanel scope="all" lang={p.lang} defaultGroupBy="person" />
          <div>
            <h4 className="text-sm font-semibold">{t('com_tenant_settings_usage_alerts_title')}</h4>
            <p className="text-text-secondary mt-0.5 mb-2 text-xs">
              {t('com_tenant_settings_usage_alerts_help')}
            </p>
            <UsageAlerts
              config={p.state.config}
              staged={p.staged}
              canWrite={p.canWrite}
              onChange={p.onChange}
            />
          </div>
        </div>,
      )}

      {adding ? (
        <AddDialog
          state={p.state}
          canKeys={canKeys}
          canGive={canManage}
          canWrite={p.canWrite}
          people={accounts.data?.people}
          proxy={proxy}
          blocked={waiting}
          initialPlan={adding.plan}
          onClose={() => setAdding(null)}
          onJob={p.onJob}
        />
      ) : null}
      {removing !== null ? (
        <RemoveProviderDialog
          providerId={removing}
          state={p.state}
          onClose={() => setRemoving(null)}
          onJob={p.onJob}
        />
      ) : null}
    </div>
  );
}
