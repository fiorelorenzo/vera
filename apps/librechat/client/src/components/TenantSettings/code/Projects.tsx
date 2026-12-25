import { useState } from 'react';
import { Button } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { readableName } from '../labels';
import { Block, SELECT, card } from '../ui';
import {
  addProject,
  amountOf,
  idFor,
  nameOf,
  parseTrigger,
  publishing,
  stageCheck,
  stageCode,
  tokenRefs,
  webAddress,
  wholeIn,
} from './model';
import { Chips, Pick, Row, SwitchRow, TypedRow } from './parts';
import type { AreaProps } from '../areas/types';
import type { CodeConfig, CodeProject, Delivery, TriggerKind, Verify } from './model';
import type { Path } from '../types';

const DELIVERY: Delivery[] = ['auto', 'ask', 'never'];
const TRIGGERS: TriggerKind[] = ['none', 'workflow', 'branch', 'tag'];

type Props = AreaProps & {
  draft: CodeConfig;
  /** Where the value at a path comes from, in words. */
  source: (path: Path) => string;
};

/** The line under a project's name. */
function useSummary() {
  const localize = useLocalize();
  return (project: CodeProject, open: boolean, jira: boolean) => {
    const repos = project.repos.map(({ repo }) => repo).join(', ');
    if (open) {
      const where = project.repos
        .map(({ repo, branch }) =>
          localize('com_tenant_settings_code_on_branch', { repo, branch: branch ?? 'main' }),
        )
        .join(', ');
      return project.team
        ? `${where} · ${localize(
            jira ? 'com_tenant_settings_code_jira_project' : 'com_tenant_settings_code_linear_team',
            { team: project.team },
          )}`
        : where;
    }
    const does = publishing(project);
    const what: TranslationKeys = `com_tenant_settings_code_publishes_${does === 'after_merge' ? 'asks' : does}`;
    return `${repos} · ${localize(what)}`;
  };
}

function Header({
  project,
  jira,
  open,
  onToggle,
}: {
  project: CodeProject;
  jira: boolean;
  open: boolean;
  onToggle?: () => void;
}) {
  const localize = useLocalize();
  const summary = useSummary();
  return (
    <div className="bg-surface-secondary -mx-4 flex items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <h4 className="text-sm font-medium">{nameOf(project.id)}</h4>
        <p className="text-text-secondary text-xs break-words">{summary(project, open, jira)}</p>
      </div>
      {onToggle ? (
        <Button variant="outline" className="min-h-11" aria-expanded={open} onClick={onToggle}>
          {localize(open ? 'com_tenant_settings_code_close' : 'com_tenant_settings_code_open')}
        </Button>
      ) : null}
    </div>
  );
}

/** What says a release of a step is up: nothing until an address is written, and then the rest of it. */
function Verification({
  step,
  project,
  index,
  ...p
}: Props & { step: 'preview' | 'production'; project: CodeProject; index: number }) {
  const localize = useLocalize();
  const block: Path = ['code', 'projects', index, 'delivery', step, 'verify'];
  const at = (key: string): Path => [...block, key];
  const set = (path: Path, value: unknown) =>
    p.onFile((staged) => stageCode(staged, p.state.config, path, value));
  const held = (p.state.config as { code?: CodeConfig }).code?.projects?.[index]?.delivery?.[step]
    ?.verify;
  /** A value put back to the default where the file does not say it is no change. */
  const setOr = (key: keyof Verify, value: unknown, fallback: unknown) =>
    set(at(key), value === fallback && held?.[key] === undefined ? undefined : value);
  const verify = project.delivery?.[step]?.verify;
  const typed = (key: 'status' | 'withinMin', least: number, most: number, fallback: number) => (
    <TypedRow
      label={localize(`com_tenant_settings_code_verify_${key}`)}
      value={verify?.[key]}
      stored={held?.[key]}
      parse={amountOf}
      valid={wholeIn(least, most)}
      problem={localize(`com_tenant_settings_code_verify_${key}_wrong`)}
      placeholder={String(fallback)}
      source={p.source(at(key))}
      disabled={!p.canWrite}
      inputMode="numeric"
      onChange={(value) => set(at(key), value)}
    />
  );
  return (
    <>
      <TypedRow
        label={localize(`com_tenant_settings_code_verify_${step}`)}
        value={verify?.check}
        stored={held?.check}
        parse={(text) => text.trim() || undefined}
        valid={webAddress}
        problem={localize('com_tenant_settings_code_verify_address_wrong')}
        placeholder={localize('com_tenant_settings_code_verify_none')}
        source={p.source(at('check'))}
        disabled={!p.canWrite}
        inputMode="url"
        onChange={(value) => p.onFile((staged) => stageCheck(staged, p.state.config, block, value))}
      />
      {verify?.check === undefined ? null : (
        <>
          {typed('status', 100, 599, 200)}
          <SwitchRow
            label={localize('com_tenant_settings_code_verify_version')}
            source={p.source(at('version'))}
            checked={verify.version === true}
            disabled={!p.canWrite}
            onChange={(on) => setOr('version', on, false)}
          />
          {typed('withinMin', 1, 120, 10)}
          <Row
            label={localize('com_tenant_settings_code_verify_onfail')}
            source={p.source(at('onFail'))}
          >
            {(labelId) => (
              <Pick
                labelId={labelId}
                value={verify.onFail ?? 'revert-pr'}
                disabled={!p.canWrite}
                options={[
                  {
                    value: 'revert-pr',
                    label: localize('com_tenant_settings_code_verify_revert'),
                  },
                  { value: 'notify', label: localize('com_tenant_settings_code_verify_notify') },
                ]}
                onChange={(value) => setOr('onFail', value, 'revert-pr')}
              />
            )}
          </Row>
        </>
      )}
    </>
  );
}

const LANGUAGES = ['auto', 'en', 'it'];

function Project({ project, index, ...p }: Props & { project: CodeProject; index: number }) {
  const localize = useLocalize();
  const may = (capability: string) => p.state.capabilities.includes(capability);
  const at = (...rest: Path): Path => ['code', 'projects', index, ...rest];
  const set = (path: Path, value: unknown) =>
    p.onFile((staged) => stageCode(staged, p.state.config, path, value));
  /** A value put back to the default on a project that does not say it is no change. */
  const setOr = (path: Path, value: unknown, fallback: unknown) => {
    const held = path.reduce<any>((node, key) => node?.[key], p.state.config);
    set(path, value === fallback && held === undefined ? undefined : value);
  };
  const modes = DELIVERY.map((value) => ({
    value,
    label: localize(`com_tenant_settings_code_mode_${value}` as TranslationKeys),
  }));
  const stored = (p.state.config as { code?: CodeConfig }).code?.projects?.[index];
  const tracker = p.draft.installations?.find(({ id }) => id === project.installation)?.tracker;
  /** While it takes ready cards, what says which ones is for who manages the people. */
  const locked = project.takeReady === true && !may('users.manage');
  const preview = parseTrigger(project.delivery?.preview?.trigger).kind;
  const production = project.delivery?.production;
  const trigger = parseTrigger(production?.trigger);
  const does = publishing(project);
  const after = does === 'after_merge' ? '_merge' : '';
  const credentials = [
    ...new Set([...tokenRefs(p.state.credentials, p.draft), project.credential]),
  ];
  const setTrigger = (kind: TriggerKind, name: string) =>
    setOr(
      at('delivery', 'production', 'trigger'),
      kind === 'none' ? 'none' : `${kind}:${name}`,
      'none',
    );
  const warning = localize(`com_tenant_settings_code_warn_text${after}` as TranslationKeys, {
    name: '\u0000',
  }).split('\u0000');
  return (
    <>
      <Row label={localize('com_tenant_settings_code_repos')} source={p.source(at('repos'))}>
        <Chips
          disabled={!p.canWrite || locked}
          items={project.repos.map(({ repo, branch }) => ({
            key: repo,
            text: `${repo} · ${branch ?? 'main'}`,
            fixed: project.repos.length === 1,
          }))}
          fields={[
            localize('com_tenant_settings_code_repo_field'),
            localize('com_tenant_settings_code_branch_field'),
          ]}
          onRemove={(i) =>
            set(
              at('repos'),
              project.repos.filter((_, n) => n !== i),
            )
          }
          onAdd={([repo, branch]) =>
            set(at('repos'), [...project.repos, { repo, branch: branch || 'main' }])
          }
        />
      </Row>
      <SwitchRow
        label={localize('com_tenant_settings_code_take_ready')}
        help={localize(`com_tenant_settings_code_take_ready_help_${tracker ?? 'linear'}`)}
        source={p.source(at('takeReady'))}
        checked={project.takeReady === true}
        disabled={!p.canWrite || !may('users.manage')}
        onChange={(on) => setOr(at('takeReady'), on, false)}
      />
      {tracker === 'github' ? (
        <TypedRow
          label={localize('com_tenant_settings_code_ready_label')}
          value={project.readyLabel}
          stored={stored?.readyLabel}
          parse={(text) => text.trim() || undefined}
          valid={() => true}
          problem=""
          placeholder={localize('com_tenant_settings_code_ready_label_none')}
          source={p.source(at('readyLabel'))}
          disabled={!p.canWrite || !may('users.manage')}
          inputMode="text"
          onChange={(value) => set(at('readyLabel'), value)}
        />
      ) : null}
      {tracker === 'jira' && project.takeReady ? (
        <TypedRow
          label={localize('com_tenant_settings_code_ready_state')}
          value={project.states?.ready}
          stored={stored?.states?.ready}
          parse={(text) => text.trim() || undefined}
          valid={() => true}
          problem=""
          placeholder={localize('com_tenant_settings_code_ready_state_none')}
          source={p.source(at('states', 'ready'))}
          disabled={!p.canWrite || !may('users.manage')}
          inputMode="text"
          onChange={(value) => set(at('states', 'ready'), value)}
        />
      ) : null}
      <Row
        label={localize('com_tenant_settings_code_token')}
        help={localize('com_tenant_settings_code_token_help')}
        source={p.source(at('credential'))}
      >
        {(labelId) => (
          <Pick
            labelId={labelId}
            value={project.credential}
            disabled={!p.canWrite || !may('credentials.write')}
            options={credentials.map((ref) => ({ value: ref, label: readableName(ref) }))}
            onChange={(value) => set(at('credential'), value)}
          />
        )}
      </Row>
      <Row
        label={localize('com_tenant_settings_code_checks')}
        help={localize('com_tenant_settings_code_checks_help')}
        source={p.source(at('checks'))}
      >
        <Chips
          disabled={!p.canWrite}
          items={(project.checks ?? []).map((command) => ({ key: command, text: command }))}
          fields={[localize('com_tenant_settings_code_check_field')]}
          onRemove={(i) =>
            set(
              at('checks'),
              (project.checks ?? []).filter((_, n) => n !== i),
            )
          }
          onAdd={([command]) => set(at('checks'), [...(project.checks ?? []), command])}
        />
      </Row>
      <SwitchRow
        label={localize('com_tenant_settings_code_screenshots')}
        source={p.source(at('proofs', 'ui'))}
        checked={project.proofs?.ui === 'screenshots'}
        disabled={!p.canWrite}
        onChange={(on) => set(at('proofs', 'ui'), on ? 'screenshots' : undefined)}
      />
      <Row
        label={localize('com_tenant_settings_code_language')}
        help={localize('com_tenant_settings_code_language_help')}
        source={p.source(at('language'))}
      >
        {(labelId) => (
          <Pick
            labelId={labelId}
            value={project.language ?? 'auto'}
            disabled={!p.canWrite}
            options={LANGUAGES.map((value) => ({
              value,
              label: localize(`com_tenant_settings_code_language_${value}` as TranslationKeys),
            }))}
            onChange={(value) => setOr(at('language'), value, 'auto')}
          />
        )}
      </Row>
      <TypedRow
        label={localize('com_tenant_settings_code_rounds')}
        value={project.rounds}
        stored={stored?.rounds}
        parse={amountOf}
        valid={wholeIn(0, 20)}
        problem={localize('com_tenant_settings_code_rounds_wrong')}
        placeholder="3"
        source={p.source(at('rounds'))}
        disabled={!p.canWrite}
        inputMode="numeric"
        onChange={(value) => set(at('rounds'), value)}
      />
      {tracker === 'linear' || tracker === 'jira' ? (
        <TypedRow
          label={localize('com_tenant_settings_code_label')}
          value={project.label}
          stored={stored?.label}
          parse={(text) => text.trim() || undefined}
          valid={() => true}
          problem=""
          placeholder={localize('com_tenant_settings_code_label_none')}
          source={p.source(at('label'))}
          disabled={!p.canWrite || locked}
          inputMode="text"
          onChange={(value) => set(at('label'), value)}
        />
      ) : null}
      {tracker === 'linear' || tracker === 'jira' ? (
        <TypedRow
          label={localize('com_tenant_settings_code_rework')}
          value={project.states?.rework}
          stored={stored?.states?.rework}
          parse={(text) => text.trim() || undefined}
          valid={() => true}
          problem=""
          placeholder={localize('com_tenant_settings_code_rework_none')}
          source={p.source(at('states', 'rework'))}
          disabled={!p.canWrite}
          inputMode="text"
          onChange={(value) => set(at('states', 'rework'), value)}
        />
      ) : null}
      <Row
        label={localize('com_tenant_settings_code_merge')}
        source={p.source(at('delivery', 'merge'))}
      >
        {(labelId) => (
          <Pick
            labelId={labelId}
            value={project.delivery?.merge ?? 'auto'}
            options={modes}
            disabled={!p.canWrite}
            onChange={(value) => setOr(at('delivery', 'merge'), value, 'auto')}
          />
        )}
      </Row>
      <Row
        label={localize('com_tenant_settings_code_preview')}
        source={p.source(at('delivery', 'preview', 'mode'))}
      >
        {(labelId) => (
          <Pick
            labelId={labelId}
            value={project.delivery?.preview?.mode ?? 'auto'}
            options={modes}
            disabled={!p.canWrite}
            onChange={(value) => setOr(at('delivery', 'preview', 'mode'), value, 'auto')}
          />
        )}
      </Row>
      {preview === 'branch' || preview === 'workflow' ? (
        <Verification {...p} step="preview" project={project} index={index} />
      ) : null}
      <Row
        label={localize('com_tenant_settings_code_production')}
        source={p.source(at('delivery', 'production', 'mode'))}
      >
        {(labelId) => (
          <Pick
            labelId={labelId}
            value={production?.mode ?? 'ask'}
            disabled={!p.canWrite}
            options={modes.map((mode) => ({
              ...mode,
              disabled: mode.value === 'auto' && !may('users.manage'),
            }))}
            onChange={(value) => setOr(at('delivery', 'production', 'mode'), value, 'ask')}
          />
        )}
      </Row>
      {does === 'itself' || does === 'after_merge' ? (
        <div className="bg-status-warning-subtle -mx-4 px-4 py-3">
          <p className="text-status-warning text-sm font-semibold">
            {localize(`com_tenant_settings_code_warn${after}` as TranslationKeys, {
              name: nameOf(project.id),
            })}
          </p>
          <p className="mt-1 text-xs">
            {warning[0]}
            <code className="bg-surface-tertiary rounded px-1 font-mono break-all">
              {trigger.name}
            </code>
            {warning[1]}
          </p>
        </div>
      ) : null}
      <Row
        label={localize('com_tenant_settings_code_released_by')}
        source={p.source(at('delivery', 'production', 'trigger'))}
      >
        {(labelId) => (
          <>
            <Pick
              labelId={labelId}
              value={trigger.kind}
              disabled={!p.canWrite}
              options={TRIGGERS.map((value) => ({
                value,
                label: localize(`com_tenant_settings_code_trigger_${value}` as TranslationKeys),
              }))}
              onChange={(kind) => setTrigger(kind as TriggerKind, trigger.name)}
            />
            {trigger.kind === 'none' ? null : (
              <input
                aria-label={localize(
                  `com_tenant_settings_code_trigger_name_${trigger.kind}` as TranslationKeys,
                )}
                placeholder={localize(
                  `com_tenant_settings_code_trigger_name_${trigger.kind}` as TranslationKeys,
                )}
                className={SELECT}
                value={trigger.name}
                disabled={!p.canWrite}
                onChange={(event) => setTrigger(trigger.kind, event.target.value)}
              />
            )}
          </>
        )}
      </Row>
      {trigger.kind === 'none' ? null : (
        <Verification {...p} step="production" project={project} index={index} />
      )}
      <SwitchRow
        label={localize('com_tenant_settings_code_containers')}
        help={localize('com_tenant_settings_code_containers_help')}
        source={p.source(at('nestedContainers'))}
        checked={project.nestedContainers === true}
        disabled={!p.canWrite || !may('users.manage')}
        onChange={(on) => setOr(at('nestedContainers'), on, false)}
      />
      <SwitchRow
        label={localize('com_tenant_settings_code_browser')}
        source={p.source(at('chrome'))}
        checked={project.chrome === true}
        disabled={!p.canWrite}
        onChange={(on) => setOr(at('chrome'), on, false)}
      />
      <Row label={localize('com_tenant_settings_code_runners')} source={p.source(at('runners'))}>
        <Chips
          disabled={!p.canWrite}
          items={
            project.runners?.length
              ? project.runners.map((name) => ({ key: name, text: name }))
              : [{ key: '', text: localize('com_tenant_settings_code_any_machine'), fixed: true }]
          }
          fields={[localize('com_tenant_settings_code_runner_field')]}
          onRemove={(i) =>
            set(
              at('runners'),
              (project.runners ?? []).filter((_, n) => n !== i),
            )
          }
          onAdd={([name]) => set(at('runners'), [...(project.runners ?? []), name])}
        />
      </Row>
      <TypedRow
        label={localize('com_tenant_settings_code_limit_project')}
        value={project.atOnce}
        stored={stored?.atOnce}
        parse={amountOf}
        valid={wholeIn(1, 64)}
        problem={localize('com_tenant_settings_code_limit_wrong', { most: 64 })}
        placeholder={localize('com_tenant_settings_code_limit_project_none')}
        source={p.source(at('atOnce'))}
        disabled={!p.canWrite}
        inputMode="numeric"
        onChange={(value) => set(at('atOnce'), value)}
      />
      <TypedRow
        label={localize('com_tenant_settings_code_memory')}
        value={project.memoryMb}
        stored={stored?.memoryMb}
        parse={amountOf}
        valid={wholeIn(512)}
        problem={localize('com_tenant_settings_code_memory_wrong')}
        placeholder={localize('com_tenant_settings_code_memory_none')}
        source={p.source(at('memoryMb'))}
        disabled={!p.canWrite}
        inputMode="numeric"
        onChange={(value) => set(at('memoryMb'), value)}
      />
    </>
  );
}

function AddProject({ onDone, ...p }: Props & { onDone: (id: string | null) => void }) {
  const localize = useLocalize();
  const installations = p.draft.installations ?? [];
  const tokens = tokenRefs(p.state.credentials, p.draft);
  const [form, setForm] = useState({
    name: '',
    installation: installations[0]?.id ?? '',
    team: '',
    label: '',
    repo: '',
    branch: '',
    credential: '',
  });
  const tracker = installations.find(({ id }) => id === form.installation)?.tracker;
  const teamed = tracker === 'linear' || tracker === 'jira';
  const text = (key: keyof typeof form, label: TranslationKeys, required = false) => (
    <label className="flex flex-col gap-1.5 text-sm font-medium">
      {localize(label)}
      <input
        required={required}
        className={SELECT}
        value={form[key]}
        onChange={(event) => setForm({ ...form, [key]: event.target.value })}
      />
    </label>
  );
  const select = (
    key: 'installation' | 'credential',
    label: TranslationKeys,
    options: { value: string; label: string }[],
  ) => (
    <label className="flex flex-col gap-1.5 text-sm font-medium">
      {localize(label)}
      <select
        required
        className={SELECT}
        value={form[key]}
        onChange={(event) => setForm({ ...form, [key]: event.target.value })}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <form
      className="grid gap-3 py-3 md:grid-cols-2"
      onSubmit={(event) => {
        event.preventDefault();
        const id = idFor(
          form.name,
          (p.draft.projects ?? []).map((project) => project.id),
        );
        const team = teamed ? form.team.trim() : '';
        const label = teamed ? form.label.trim() : '';
        p.onFile((staged) =>
          addProject(staged, p.state.config, {
            id,
            installation: form.installation,
            ...(team ? { team } : {}),
            ...(label ? { label } : {}),
            repos: [{ repo: form.repo.trim(), branch: form.branch.trim() || 'main' }],
            credential: form.credential,
          }),
        );
        onDone(id);
      }}
    >
      {text('name', 'com_tenant_settings_code_name_field', true)}
      {installations.length > 1
        ? select(
            'installation',
            'com_tenant_settings_code_trackers',
            installations.map(({ id, tracker }) => ({
              value: id,
              label: `${nameOf(tracker)}, ${id}`,
            })),
          )
        : null}
      {tracker === 'linear' ? text('team', 'com_tenant_settings_code_team_field') : null}
      {tracker === 'jira' ? text('team', 'com_tenant_settings_code_jira_field', true) : null}
      {teamed ? text('label', 'com_tenant_settings_code_label_field') : null}
      {text('repo', 'com_tenant_settings_code_repo_field', true)}
      {text('branch', 'com_tenant_settings_code_branch_field')}
      {select('credential', 'com_tenant_settings_code_token', [
        { value: '', label: localize('com_tenant_settings_code_token_choose') },
        ...tokens.map((ref) => ({ value: ref, label: readableName(ref) })),
      ])}
      <div className="flex gap-2 md:col-span-2">
        <Button type="submit" variant="outline" className="min-h-11">
          {localize('com_tenant_settings_code_add_project')}
        </Button>
        <Button type="button" variant="outline" className="min-h-11" onClick={() => onDone(null)}>
          {localize('com_ui_cancel')}
        </Button>
      </div>
    </form>
  );
}

export default function Projects(p: Props) {
  const localize = useLocalize();
  const projects = p.draft.projects ?? [];
  const [open, setOpen] = useState<string | null>(projects[0]?.id ?? null);
  const [adding, setAdding] = useState(false);
  /** A new project names a tracker and a token, and choosing a token takes the right to manage credentials. */
  const mayAdd =
    (p.draft.installations?.length ?? 0) > 0 &&
    tokenRefs(p.state.credentials, p.draft).length > 0 &&
    p.state.capabilities.includes('credentials.write');
  return (
    <Block
      title={localize('com_tenant_settings_code_projects')}
      help={p.canWrite ? localize('com_tenant_settings_code_projects_help') : undefined}
    >
      <div className={cn(card, 'overflow-hidden')}>
        {projects.map((project, index) => {
          const shown = p.canWrite && open === project.id;
          return (
            <div key={project.id} className="divide-border-light divide-y">
              <Header
                project={project}
                jira={
                  p.draft.installations?.some(
                    ({ id, tracker }) => id === project.installation && tracker === 'jira',
                  ) === true
                }
                open={shown}
                onToggle={p.canWrite ? () => setOpen(shown ? null : project.id) : undefined}
              />
              {shown ? <Project {...p} project={project} index={index} /> : null}
            </div>
          );
        })}
        {p.canWrite && adding ? (
          <AddProject
            {...p}
            onDone={(id) => {
              setAdding(false);
              if (id !== null) {
                setOpen(id);
              }
            }}
          />
        ) : null}
        {p.canWrite && !adding ? (
          <div className="py-3">
            <Button
              variant="outline"
              className="min-h-11"
              disabled={!mayAdd}
              onClick={() => setAdding(true)}
            >
              + {localize('com_tenant_settings_code_add_project')}
            </Button>
          </div>
        ) : null}
        {!p.canWrite && projects.length === 0 ? (
          <p className="text-text-secondary py-3 text-sm">
            {localize('com_tenant_settings_code_no_projects')}
          </p>
        ) : null}
      </div>
    </Block>
  );
}
