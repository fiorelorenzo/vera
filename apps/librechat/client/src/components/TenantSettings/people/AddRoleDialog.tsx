import { useState } from 'react';
import { Input } from '@librechat/client';
import { capKey } from '../labels';
import { problemText, useSaveChange } from '../useTenantSettings';
import { Callout, CONTROL, FormRow, StepButtons, StepDialog } from '../ui';
import type { PickOption } from '../ui';
import { RESTART_TEXT } from '../reach';
import { DraftReach, GrantsPicker } from './Pickers';
import {
  addRoleRequest,
  newRole,
  orderGrants,
  ROLE_NAME_MAX,
  roleNameProblem,
  scopeComplete,
} from './ops';
import { everybodyHolds } from './accounts';
import type { RoleNameProblem, Scope } from './ops';
import { useLocalize } from '~/hooks';
type Translate = ReturnType<typeof useLocalize>;

type Props = {
  open: boolean;
  /** The parent mounts the dialog with a new `key` per opening, so every opening starts on step one with nothing typed. */
  onClose: () => void;
  config: Record<string, any>;
  revision: string;
  options: { voices: PickOption[]; connectors: PickOption[] };
  onJob: (id: string) => void;
};

const STEP_TITLES = [
  'com_tenant_settings_people_role_step_name',
  'com_tenant_settings_people_role_step_can',
  'com_tenant_settings_people_role_step_reach',
  'com_tenant_settings_people_role_step_summary',
] as const;
const STEPS = STEP_TITLES.length;
const EVERYTHING: Scope = { mode: 'all', ids: [] };

/** The words for what is wrong with a role name; nothing typed yet is not wrong. */
function nameWords(t: Translate, problem: RoleNameProblem | null, name: string) {
  if (!problem || problem.kind === 'empty') return null;
  if (problem.kind === 'long') {
    return t('com_tenant_settings_people_role_name_long', { max: ROLE_NAME_MAX });
  }
  if (problem.kind === 'reserved')
    return t('com_tenant_settings_people_role_name_reserved', { name });
  return t('com_tenant_settings_people_role_name_taken');
}

/** What a scope reaches, in words: "Everything", or the names ticked. */
function reachWords(t: Translate, scope: Scope, options: PickOption[]): string {
  if (scope.mode === 'all') return t('com_tenant_settings_people_scope_all');
  return scope.ids.map((id) => options.find((o) => o.value === id)?.label ?? id).join(', ');
}

/** Add a role in four steps: its name, what it may do, what it reaches, then what will change. Saves at once. */
export function AddRoleDialog({ open, onClose, config, revision, options, onJob }: Props) {
  const t = useLocalize();
  const save = useSaveChange();
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [grants, setGrants] = useState<string[]>([]);
  const [voices, setVoices] = useState<Scope>(EVERYTHING);
  const [connectors, setConnectors] = useState<Scope>(EVERYTHING);
  const problem = roleNameProblem(name, config);

  const close = onClose;

  const canNext = ((): boolean => {
    if (step === 0) {
      return problem === null;
    }
    return step === 2 ? scopeComplete(voices) && scopeComplete(connectors) : true;
  })();
  const send = () =>
    save.mutate(
      addRoleRequest(
        config,
        newRole({ name, grants: [...grants, ...everybodyHolds(config)], voices, connectors }),
        revision,
      ),
      {
        onSuccess: (result) => {
          close();
          if (result.job) onJob(result.job.id);
        },
      },
    );

  const can = orderGrants(grants)
    .map((capability) => t(capKey(capability)).toLowerCase())
    .join(', ');

  return (
    <StepDialog
      open={open}
      onOpenChange={(next) => (next ? undefined : close())}
      title={t('com_tenant_settings_people_role_title')}
      stepTitle={t(STEP_TITLES[step])}
      step={step}
      steps={STEPS}
      footer={
        <StepButtons
          step={step}
          last={step === STEPS - 1}
          canNext={canNext}
          busy={save.isLoading}
          onBack={() => setStep(step - 1)}
          onNext={() => setStep(step + 1)}
          onSave={send}
          onCancel={close}
        />
      }
    >
      {step === 0 ? (
        <FormRow
          label={t('com_tenant_settings_people_role_name_label')}
          help={t('com_tenant_settings_people_role_name_help')}
          problem={nameWords(t, problem, name.trim())}
          htmlFor="people-role-name"
        >
          <Input
            id="people-role-name"
            autoComplete="off"
            className={CONTROL}
            value={name}
            aria-invalid={problem !== null && problem.kind !== 'empty'}
            aria-describedby="people-role-name-help people-role-name-problem"
            onChange={(e) => setName(e.target.value)}
          />
        </FormRow>
      ) : null}
      {step === 1 ? (
        <>
          <p className="text-text-secondary text-sm">
            {t('com_tenant_settings_people_role_can_help')}
          </p>
          <GrantsPicker
            value={grants}
            onChange={setGrants}
            outside={config.features?.outside === true}
          />
        </>
      ) : null}
      {step === 2 ? (
        <>
          <p className="text-text-secondary text-sm">
            {t('com_tenant_settings_people_role_reach_help')}
          </p>
          <DraftReach
            voices={voices}
            connectors={connectors}
            options={options}
            onVoices={setVoices}
            onConnectors={setConnectors}
          />
        </>
      ) : null}
      {step === 3 ? (
        <>
          <p className="text-sm">
            {t('com_tenant_settings_people_role_summary', { name: name.trim() })}
          </p>
          <ul className="text-text-secondary list-disc pl-5 text-sm">
            <li>
              {grants.length > 0
                ? t('com_tenant_settings_people_role_summary_can', { list: can })
                : t('com_tenant_settings_people_role_summary_none')}
            </li>
            <li>
              {t('com_tenant_settings_people_role_summary_voices', {
                list: reachWords(t, voices, options.voices),
              })}
            </li>
            <li>
              {t('com_tenant_settings_people_role_summary_connectors', {
                list: reachWords(t, connectors, options.connectors),
              })}
            </li>
          </ul>
          <Callout tone="info">{t(RESTART_TEXT.render)}</Callout>
          {save.error ? (
            <Callout tone="error">
              {problemText(save.error) || t('com_tenant_settings_error')}
            </Callout>
          ) : null}
        </>
      ) : null}
    </StepDialog>
  );
}
