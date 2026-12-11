import { useState } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Button, Input, Textarea } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { CONTROL, Callout, FormRow, SAVE, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import { useSaveTeamSkill, useTeamSkill } from '../useTeamSkills';
import type { TeamSkillChange, TeamSkillLimits } from '../useTeamSkills';
import { bodyCounters, canSave, descriptionState, nameProblem, refusal } from './rules';

/** A count against its limit: said in words and with an icon when it is over, so colour is never the only signal. */
function CounterLine({ id, over, children }: { id: string; over: boolean; children: ReactNode }) {
  return (
    <p
      id={id}
      className={cn(
        'flex items-center gap-1.5 text-xs',
        over ? 'text-status-error' : 'text-text-secondary',
      )}
    >
      {over ? <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" /> : null}
      <span>{children}</span>
    </p>
  );
}

function Shell({
  title,
  stepTitle,
  onClose,
  children,
  footer,
}: {
  title: string;
  stepTitle: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <StepDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={title}
      stepTitle={stepTitle}
      step={0}
      steps={1}
      footer={footer}
    >
      {children}
    </StepDialog>
  );
}

type Initial = { description: string; body: string; agents: boolean };

function SkillForm({
  name: given,
  initial,
  limits,
  onClose,
  onSaved,
}: {
  name: string | null;
  initial: Initial;
  limits: TeamSkillLimits;
  onClose: () => void;
  onSaved: (result: TeamSkillChange, name: string) => void;
}) {
  const localize = useLocalize();
  const save = useSaveTeamSkill();
  const editing = given !== null;
  const [name, setName] = useState(given ?? '');
  const [description, setDescription] = useState(initial.description);
  const [body, setBody] = useState(initial.body);
  const [agents, setAgents] = useState(initial.agents);
  const [why, setWhy] = useState('');
  const [error, setError] = useState<unknown>(null);

  const problem = nameProblem(name);
  const nameText = problem ? localize(`com_tenant_settings_skills_name_${problem}`) : null;
  const state = descriptionState(description, limits);
  const { chars, lines } = bodyCounters(body, limits);
  const ready = canSave({ name, description, body }, limits);

  const send = () => {
    setError(null);
    const note = why.trim();
    save.mutate(
      { name, description: description.trim(), body, agents, ...(note ? { why: note } : {}) },
      { onSuccess: (result) => onSaved(result, name), onError: setError },
    );
  };

  // A refusal by the lint lists its problems in the service's words; anything else says what the service said or a plain sentence.
  const banner = (() => {
    if (!error) {
      return null;
    }
    const { problems } = refusal(error);
    if (problems.length === 0) {
      return (
        <Callout tone="error">
          {problemText(error) || localize('com_tenant_settings_error')}
        </Callout>
      );
    }
    return (
      <Callout tone="error">
        <p className="font-medium">{localize('com_tenant_settings_skills_refused')}</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-5">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      </Callout>
    );
  })();

  return (
    <Shell
      title={
        editing
          ? localize('com_tenant_settings_skills_edit_title', { name })
          : localize('com_tenant_settings_skills_write')
      }
      stepTitle={localize('com_tenant_settings_skills_dialog_text')}
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            className={SAVE}
            loading={save.isLoading}
            disabled={!ready}
            onClick={send}
          >
            {localize('com_tenant_settings_save')}
          </Button>
        </>
      }
    >
      {banner}
      <FormRow
        label={localize('com_tenant_settings_skills_name_label')}
        help={
          editing
            ? localize('com_tenant_settings_skills_name_locked')
            : localize('com_tenant_settings_skills_name_help')
        }
        problem={nameText}
        htmlFor="skill-name"
      >
        <Input
          id="skill-name"
          className={CONTROL}
          value={name}
          disabled={editing}
          maxLength={60}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={nameText ? true : undefined}
          aria-describedby={nameText ? 'skill-name-help skill-name-problem' : 'skill-name-help'}
          onChange={(e) => setName(e.target.value)}
        />
      </FormRow>
      <FormRow
        label={localize('com_tenant_settings_skills_description_label')}
        help={localize('com_tenant_settings_skills_description_help')}
        htmlFor="skill-description"
      >
        <Input
          id="skill-description"
          className={CONTROL}
          value={description}
          autoComplete="off"
          aria-describedby="skill-description-help skill-description-count"
          onChange={(e) => setDescription(e.target.value.replace(/\r?\n/g, ' '))}
        />
        <CounterLine id="skill-description-count" over={state === 'long'}>
          {localize('com_tenant_settings_skills_description_count', {
            used: description.trim().length,
            max: limits.descriptionMax,
          })}
          {state === 'short'
            ? ` ${localize('com_tenant_settings_skills_description_short', { min: limits.descriptionMin })}`
            : ''}
          {state === 'long' ? ` ${localize('com_tenant_settings_skills_over')}` : ''}
        </CounterLine>
      </FormRow>
      <FormRow
        label={localize('com_tenant_settings_skills_body_label')}
        help={
          <>
            {localize('com_tenant_settings_skills_body_help')}
            {/* The Tab key does nothing on a phone: the hint is drawn only where a fine pointer (a mouse, a keyboard) exists. */}
            <span className="hidden [@media(pointer:fine)]:inline">
              {' '}
              {localize('com_tenant_settings_skills_body_tab')}
            </span>
          </>
        }
        htmlFor="skill-body"
      >
        <Textarea
          id="skill-body"
          className="min-h-64 resize-y font-mono text-sm"
          rows={14}
          value={body}
          spellCheck={false}
          aria-describedby="skill-body-help skill-body-count"
          onChange={(e) => setBody(e.target.value)}
        />
        <CounterLine id="skill-body-count" over={chars.over || lines.over}>
          {localize('com_tenant_settings_skills_body_count', {
            chars: chars.used,
            maxChars: chars.max,
            lines: lines.used,
            maxLines: lines.max,
          })}
          {chars.over || lines.over ? ` ${localize('com_tenant_settings_skills_over')}` : ''}
        </CounterLine>
      </FormRow>
      <div className="py-3">
        <label className="flex min-h-11 cursor-pointer items-start gap-2.5 py-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 h-5 w-5 shrink-0"
            checked={agents}
            aria-describedby="skill-agents-help"
            onChange={(e) => setAgents(e.target.checked)}
          />
          <span className="min-w-0 break-words">
            {localize('com_tenant_settings_skills_agents')}
          </span>
        </label>
        <p id="skill-agents-help" className="text-text-secondary pl-[1.875rem] text-xs">
          {localize('com_tenant_settings_skills_agents_help')}
        </p>
      </div>
      <FormRow
        label={localize('com_tenant_settings_skills_why_label')}
        help={localize('com_tenant_settings_skills_why_help')}
        htmlFor="skill-why"
      >
        <Input
          id="skill-why"
          className={CONTROL}
          value={why}
          maxLength={200}
          autoComplete="off"
          onChange={(e) => setWhy(e.target.value)}
        />
      </FormRow>
      <p className="text-text-secondary text-sm">{localize('com_tenant_settings_skills_reach')}</p>
    </Shell>
  );
}

/**
 * The skill editor: writing a new skill (no name) or changing one (its name is locked, its text comes from the service so it
 * is what the team holds now). A refused save keeps every typed word and lists the service's problems.
 */
export function SkillDialog({
  name,
  limits,
  onClose,
  onSaved,
}: {
  name: string | null;
  limits: TeamSkillLimits;
  onClose: () => void;
  onSaved: (result: TeamSkillChange, name: string) => void;
}) {
  const localize = useLocalize();
  const skill = useTeamSkill(name);

  if (name === null) {
    return (
      <SkillForm
        name={null}
        initial={{ description: '', body: '', agents: false }}
        limits={limits}
        onClose={onClose}
        onSaved={onSaved}
      />
    );
  }
  if (skill.data) {
    return (
      <SkillForm
        name={name}
        initial={{
          description: skill.data.description,
          body: skill.data.body,
          agents: skill.data.agents === true,
        }}
        limits={limits}
        onClose={onClose}
        onSaved={onSaved}
      />
    );
  }
  return (
    <Shell
      title={localize('com_tenant_settings_skills_edit_title', { name })}
      stepTitle={localize('com_tenant_settings_skills_dialog_text')}
      onClose={onClose}
      footer={
        <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
          {localize('com_ui_close')}
        </Button>
      }
    >
      {skill.isError ? (
        <Callout tone="error">
          {problemText(skill.error) || localize('com_tenant_settings_skills_unavailable')}
        </Callout>
      ) : (
        <p role="status" className="text-text-secondary text-sm">
          {localize('com_tenant_settings_loading')}
        </p>
      )}
    </Shell>
  );
}
