import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@librechat/client';
import { useAuthContext } from '~/hooks/AuthContext';
import { useLocalize } from '~/hooks';
import { cn, formatWhen } from '~/utils';
import { CredentialRow } from '../CredentialRow';
import { AreaIntro, Block, ENTER, SELECT, card } from '../ui';
import { aboveZero, amountOf, draftOf, minutesOf, nameOf, stageCode } from '../code/model';
import { Chips, Pick, Row } from '../code/parts';
import { useCodeSetup } from '../code/useCodeSetup';
import Projects from '../code/Projects';
import { pathKey } from '../ops';
import type { CodeConfig, CodeInstallation } from '../code/model';
import type { CodeSetup, PairedMachine } from '../code/useCodeSetup';
import type { AreaProps } from './types';
import type { Path } from '../types';

/** The command that pairs a machine, typed as it is in every language. */
const PAIR = 'vera code enable';

type Props = AreaProps & {
  draft: CodeConfig;
  source: (path: Path) => string;
  set: (path: Path, value: unknown) => void;
};

function Tracker({
  installation,
  index,
  setup,
  ...p
}: Props & { installation: CodeInstallation; index: number; setup: CodeSetup | undefined }) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const [changing, setChanging] = useState(false);
  const may = (capability: string) => p.state.capabilities.includes(capability);
  const answers = setup?.trackers.find(({ id }) => id === installation.id);
  const github = installation.tracker === 'github';
  const jira = installation.tracker === 'jira';
  /* Where an account is not an address, a delegator names the person in Vera too. */
  const byAccount = github || jira;
  let account: 'email' | 'login' | 'accountId' = github ? 'login' : 'email';
  if (jira) {
    account = 'accountId';
  }
  const accountLabel = jira
    ? 'com_tenant_settings_code_account_field'
    : 'com_tenant_settings_code_login_field';
  const delegators = installation.delegators ?? [];
  const me = user?.email?.toLowerCase();
  const path: Path = ['code', 'installations', index, 'delegators'];
  const refs = Object.entries(installation.app)
    .filter(([key]) => key !== 'appId')
    .map(([, ref]) => ref);
  const items = delegators.map((delegator) => {
    const name = delegator[account] ?? '';
    /* A Jira account id says nothing to a person: the delegator's address in Vera does. */
    const shown = jira ? (delegator.person ?? name) : name;
    const address = jira ? delegator.person : delegator.email;
    return {
      key: name,
      text: address?.toLowerCase() === me ? localize('com_tenant_settings_code_you') : shown,
    };
  });
  /** With no list only the owner may start a card (`code.installations[].delegators`). */
  const empty = delegators.length === 0;
  /* GitHub and Jira have no default: with no list nobody may (`linear-intake.mjs`, `personOf`). */
  const ownerAlone = empty && !byAccount;
  const owner = (p.state.config as { access?: { owner?: string } }).access?.owner;
  const ownerText =
    owner && owner.toLowerCase() !== me ? owner : localize('com_tenant_settings_code_you');
  return (
    <>
      <Row
        label={`${nameOf(installation.tracker)}, ${installation.id}`}
        help={localize('com_tenant_settings_code_tracker_help')}
        source={localize('com_tenant_settings_code_source_config')}
      >
        {answers ? (
          <span
            className={
              answers.ok
                ? 'text-status-success text-sm font-medium'
                : 'text-status-error text-sm font-medium'
            }
          >
            {localize(
              answers.ok
                ? 'com_tenant_settings_code_signed_in'
                : 'com_tenant_settings_code_not_answering',
            )}
          </span>
        ) : null}
        {p.canWrite && may('credentials.write') ? (
          <Button
            variant="outline"
            className="min-h-11"
            aria-expanded={changing}
            onClick={() => setChanging(!changing)}
          >
            {localize(
              changing ? 'com_tenant_settings_code_close' : 'com_tenant_settings_code_change',
            )}
          </Button>
        ) : null}
      </Row>
      {changing ? (
        <ul>
          {p.state.credentials
            .filter((row) => refs.includes(row.ref))
            .map((row) => (
              <CredentialRow key={row.ref} row={row} canWrite lang={p.lang} />
            ))}
        </ul>
      ) : null}
      <Row
        label={localize('com_tenant_settings_code_delegators')}
        help={localize(
          empty && byAccount
            ? 'com_tenant_settings_code_delegators_nobody'
            : 'com_tenant_settings_code_delegators_help',
        )}
        source={p.source(path)}
      >
        <Chips
          disabled={!p.canWrite || !may('users.manage')}
          items={ownerAlone ? [{ key: 'owner', text: ownerText, fixed: true }] : items}
          fields={
            byAccount
              ? [localize(accountLabel), localize('com_tenant_settings_code_person_field')]
              : [localize('com_tenant_settings_code_email_field')]
          }
          onRemove={(i) =>
            p.set(
              path,
              delegators.filter((_, n) => n !== i),
            )
          }
          onAdd={([first, person]) => {
            const added = { [account]: first, ...(byAccount ? { person } : {}) };
            /* The first name written must not take the owner's right away. */
            const kept = ownerAlone && owner ? [{ email: owner }] : delegators;
            p.set(path, [...kept, added]);
          }}
        />
      </Row>
    </>
  );
}

/** A limit typed as text: what is typed stays on screen, whatever it reads as. */
function Limit({
  label,
  path,
  value,
  format,
  parse,
  problem,
  ...p
}: Props & {
  label: string;
  path: Path;
  value: unknown;
  format: (value: unknown) => string;
  parse: (text: string) => unknown;
  problem: string;
}) {
  const localize = useLocalize();
  const [typed, setTyped] = useState<string | null>(null);
  const text = typed !== null && parse(typed) === value ? typed : format(value);
  const wrong = !aboveZero(value) && pathKey(path) in p.staged.edits;
  return (
    <Row
      label={label}
      problem={wrong ? problem : null}
      source={wrong ? localize('com_tenant_settings_code_source_unsaved') : p.source(path)}
    >
      {(labelId) => (
        <input
          aria-labelledby={labelId}
          aria-invalid={wrong}
          className={cn(SELECT, wrong && 'border-status-error')}
          inputMode="decimal"
          placeholder={localize('com_tenant_settings_code_no_limit')}
          value={text}
          disabled={!p.canWrite}
          onChange={(event) => {
            setTyped(event.target.value);
            p.set(path, parse(event.target.value));
          }}
        />
      )}
    </Row>
  );
}

function Runs(p: Props) {
  const localize = useLocalize();
  const [replacing, setReplacing] = useState(false);
  const agent = p.draft.agent ?? {};
  const roles = agent.models?.roles ?? {};
  const models = (p.state.modelCatalog?.providers ?? []).flatMap((provider) =>
    provider.models
      .filter((model) => model.enabled)
      .map((model) => ({ value: `${provider.id}/${model.id}`, label: model.label })),
  );
  const options = (current: string | undefined, empty: string) => [
    { value: '', label: empty },
    ...models,
    ...(current && !models.some(({ value }) => value === current)
      ? [{ value: current, label: current }]
      : []),
  ];
  const role = (name: 'default' | 'smol'): Path => ['code', 'agent', 'models', 'roles', name];
  const reviewing = agent.advisor?.enabled === true;
  const reviewerPath: Path = ['code', 'agent', 'models', 'roles', 'advisor'];
  const enabledPath: Path = ['code', 'agent', 'advisor', 'enabled'];
  const key = p.state.credentials.find((row) => row.ref === p.draft.githubApp?.privateKey);
  const hours = (value: unknown) => {
    if (typeof value !== 'number' || value <= 0 || value % 60 !== 0) {
      return null;
    }
    const count = value / 60;
    return localize(
      count === 1 ? 'com_tenant_settings_code_hours_one' : 'com_tenant_settings_code_hours_other',
      { count },
    );
  };
  const duration = (value: unknown) => {
    if (typeof value !== 'number') {
      return value === undefined ? '' : String(value);
    }
    return hours(value) ?? localize('com_tenant_settings_code_minutes', { count: value });
  };
  return (
    <Block
      title={localize('com_tenant_settings_code_runs')}
      help={localize('com_tenant_settings_code_runs_help')}
    >
      <div className={card}>
        {(['default', 'smol'] as const).map((name) => (
          <Row
            key={name}
            label={localize(
              name === 'default'
                ? 'com_tenant_settings_code_model_main'
                : 'com_tenant_settings_code_model_small',
            )}
            source={p.source(role(name))}
          >
            {(labelId) => (
              <Pick
                labelId={labelId}
                value={roles[name] ?? ''}
                options={options(roles[name], localize('com_tenant_settings_code_not_chosen'))}
                disabled={!p.canWrite}
                onChange={(value) => p.set(role(name), value || undefined)}
              />
            )}
          </Row>
        ))}
        <Row
          label={localize('com_tenant_settings_code_reviewer')}
          help={localize('com_tenant_settings_code_reviewer_help')}
          source={p.source(enabledPath)}
        >
          {(labelId) => (
            <Pick
              labelId={labelId}
              value={reviewing ? (roles.advisor ?? '') : ''}
              options={options(roles.advisor, localize('com_tenant_settings_code_reviewer_off'))}
              disabled={!p.canWrite}
              onChange={(value) => {
                if (value) {
                  p.set(reviewerPath, value);
                  p.set(enabledPath, true);
                } else {
                  p.set(enabledPath, false);
                }
              }}
            />
          )}
        </Row>
        <Limit
          {...p}
          label={localize('com_tenant_settings_code_max_cost')}
          path={['code', 'agent', 'limits', 'maxCostUsd']}
          value={agent.limits?.maxCostUsd}
          format={(value) => (value === undefined ? '' : String(value))}
          parse={amountOf}
          problem={localize('com_tenant_settings_code_max_cost_wrong')}
        />
        <Limit
          {...p}
          label={localize('com_tenant_settings_code_longest')}
          path={['code', 'agent', 'limits', 'wallClockMin']}
          value={agent.limits?.wallClockMin}
          format={duration}
          parse={minutesOf}
          problem={localize('com_tenant_settings_code_longest_wrong')}
        />
        <Row
          label={localize('com_tenant_settings_code_github_app')}
          help={localize('com_tenant_settings_code_github_app_help')}
          source={localize(
            p.draft.githubApp
              ? 'com_tenant_settings_code_source_config'
              : 'com_tenant_settings_code_source_default',
          )}
        >
          <span
            className={
              key?.set
                ? 'text-status-success text-sm font-medium'
                : 'text-text-secondary text-sm font-medium'
            }
          >
            {localize(
              key?.set
                ? 'com_tenant_settings_code_key_stored'
                : 'com_tenant_settings_code_key_none',
            )}
          </span>
          {key && p.canWrite && p.state.capabilities.includes('credentials.write') ? (
            <Button
              variant="outline"
              className="min-h-11"
              aria-expanded={replacing}
              onClick={() => setReplacing(!replacing)}
            >
              {localize(
                replacing ? 'com_tenant_settings_code_close' : 'com_tenant_settings_cred_replace',
              )}
            </Button>
          ) : null}
        </Row>
        {replacing && key ? (
          <ul>
            <CredentialRow row={key} canWrite lang={p.lang} />
          </ul>
        ) : null}
        <Row
          label={localize('com_tenant_settings_code_image')}
          source={localize('com_tenant_settings_code_source_operator')}
        >
          <span className="text-sm break-all">
            {p.draft.image ?? localize('com_tenant_settings_code_image_release')}
          </span>
        </Row>
      </div>
    </Block>
  );
}

function Machines({ machines }: { machines: PairedMachine[] }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const state = ({ online, running, seenAt }: PairedMachine) => {
    if (!online) {
      return seenAt
        ? localize('com_tenant_settings_code_offline_since', {
            when: formatWhen(seenAt, i18n.language),
          })
        : localize('com_tenant_settings_code_offline');
    }
    if (running === 0) {
      return localize('com_tenant_settings_code_online');
    }
    return localize(
      running === 1
        ? 'com_tenant_settings_code_online_cards_one'
        : 'com_tenant_settings_code_online_cards_other',
      { count: running },
    );
  };
  const help = localize('com_tenant_settings_code_machines_help', { command: '\u0000' }).split(
    '\u0000',
  );
  return (
    <section aria-label={localize('com_tenant_settings_code_machines')} className="mt-8">
      <h3 className="text-base font-semibold">{localize('com_tenant_settings_code_machines')}</h3>
      <p className="text-text-secondary mt-0.5 mb-2 text-sm">
        {help[0]}
        <code className="bg-surface-tertiary rounded px-1 font-mono text-xs">{PAIR}</code>
        {help[1]}
      </p>
      {machines.length > 0 ? (
        <div className={card}>
          {machines.map((machine) => (
            <Row
              key={machine.key}
              label={machine.name}
              source={localize('com_tenant_settings_code_paired')}
            >
              <span
                className={
                  machine.online
                    ? 'text-status-success text-sm font-medium'
                    : 'text-text-secondary text-sm'
                }
              >
                {state(machine)}
              </span>
            </Row>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Vera Code (`docs/servers/code.md`): where delegated cards come from, what each project's card is worked in, how runs are set up and on
 * which machines. Each value says where it comes from, and is staged in the one bar. Who may not write sees the projects, and changes nothing.
 */
export default function Code(p: AreaProps) {
  const localize = useLocalize();
  const setup = useCodeSetup();
  const draft = draftOf(p.state.config, p.staged);
  /** A value the file says, or the product's own; a staged one is read as the file it will be written to. */
  const source = (path: Path) => {
    const held = path.slice(1).reduce<any>((node, key) => node?.[key], draft);
    return localize(
      held === undefined
        ? 'com_tenant_settings_code_source_default'
        : 'com_tenant_settings_code_source_here',
    );
  };
  const set = (path: Path, value: unknown) =>
    p.onFile((staged) => stageCode(staged, p.state.config, path, value));
  const props = { ...p, draft, source, set };
  return (
    <div className={ENTER}>
      <AreaIntro
        title={localize('com_tenant_settings_area_code')}
        text={localize('com_tenant_settings_area_code_text')}
      />
      {p.canWrite ? null : (
        <div className="border-border-light rounded-lg border px-4 py-3">
          <p className="text-sm font-semibold">{localize('com_tenant_settings_code_read_only')}</p>
          <p className="text-text-secondary mt-0.5 text-xs">
            {localize('com_tenant_settings_code_read_only_text')}
          </p>
        </div>
      )}
      {p.canWrite ? (
        <Block
          title={localize('com_tenant_settings_code_trackers')}
          help={localize('com_tenant_settings_code_trackers_help')}
        >
          <div className={card}>
            {(draft.installations ?? []).map((installation, index) => (
              <Tracker
                key={installation.id}
                {...props}
                installation={installation}
                index={index}
                setup={setup.data}
              />
            ))}
            {(draft.installations ?? []).length === 0 ? (
              <p className="text-text-secondary py-3 text-sm">
                {localize('com_tenant_settings_code_no_trackers')}
              </p>
            ) : null}
          </div>
        </Block>
      ) : null}
      <div className="mt-8">
        <Projects {...props} />
      </div>
      {p.canWrite ? <Runs {...props} /> : null}
      {p.canWrite && setup.data?.machines ? <Machines machines={setup.data.machines} /> : null}
    </div>
  );
}
