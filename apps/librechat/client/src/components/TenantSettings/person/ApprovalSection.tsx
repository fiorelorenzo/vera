import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { ShieldCheck, TriangleAlert, X } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { Segmented } from '../Choices';
import { AreaIntro, AreaLoading, Block, Callout, card } from '../ui';
import { problemText } from '../useTenantSettings';
import { useApprovals, useChangeApprovals } from '../useApprovals';
import type {
  ApprovalChange,
  ApprovalMode,
  ApprovalSettings,
  ApprovalsAnswer,
} from '../useApprovals';

const MODE_LABEL: Record<ApprovalMode, TranslationKeys> = {
  'always-ask-cached': 'com_approvals_mode_always_ask_cached',
  'always-ask': 'com_approvals_mode_always_ask',
  write: 'com_approvals_mode_write',
  yolo: 'com_approvals_mode_yolo',
};

const MODE_HELP: Record<ApprovalMode, TranslationKeys> = {
  'always-ask-cached': 'com_approvals_mode_always_ask_cached_help',
  'always-ask': 'com_approvals_mode_always_ask_help',
  write: 'com_approvals_mode_write_help',
  yolo: 'com_approvals_mode_yolo_help',
};

type ListField = 'ask' | 'allow' | 'restrictedFolders';

/** The whole of a list's entries: one row each, a remove button on every row, and an add field. Saved at once, a change at a time. */
function EntryList({
  title,
  help,
  entries,
  addLabel,
  placeholder,
  disabled,
  note,
  onChange,
}: {
  title: string;
  help: string;
  entries: string[];
  addLabel: string;
  placeholder: string;
  disabled: boolean;
  note?: string;
  onChange: (next: string[]) => void;
}) {
  const localize = useLocalize();
  const fieldId = useId();
  const [draft, setDraft] = useState('');
  const text = draft.trim().replace(/\s+/g, ' ');
  const known = entries.includes(text);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (text === '' || known || disabled) {
      return;
    }
    onChange([...entries, text]);
    setDraft('');
  };
  return (
    <Block title={title} help={help}>
      {note ? (
        <Callout tone="info" icon className="mb-2">
          {note}
        </Callout>
      ) : null}
      {entries.length === 0 ? (
        <p className="text-text-secondary text-sm" data-testid="entries-none">
          {localize('com_approvals_none')}
        </p>
      ) : (
        <ul className={card}>
          {entries.map((entry) => (
            <li key={entry} className="flex items-center justify-between gap-3 py-2">
              <code className="text-text-primary min-w-0 text-sm break-all">{entry}</code>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-9 w-9 shrink-0"
                disabled={disabled}
                aria-label={localize('com_approvals_remove', { entry })}
                onClick={() => onChange(entries.filter((other) => other !== entry))}
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form className="mt-2 flex items-center gap-2" onSubmit={submit}>
        <label htmlFor={fieldId} className="sr-only">
          {addLabel}
        </label>
        <Input
          id={fieldId}
          value={draft}
          disabled={disabled}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          className="h-11 min-w-0 flex-1 font-mono"
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button
          type="submit"
          variant="outline"
          className="min-h-11"
          disabled={disabled || text === '' || known}
        >
          {localize('com_approvals_add')}
        </Button>
      </form>
    </Block>
  );
}

const ORDER: ApprovalMode[] = ['always-ask-cached', 'always-ask', 'write', 'yolo'];

/** The mode a person holds, the cap on it, and what to tell them of either. */
function Mode({
  answer,
  saving,
  onChange,
}: {
  answer: ApprovalsAnswer;
  saving: boolean;
  onChange: (mode: ApprovalMode) => void;
}) {
  const localize = useLocalize();
  const labelId = useId();
  const { settings, cap, limited, effective } = answer;
  const modes = answer.modes.length > 0 ? answer.modes : ORDER;
  const allowedUpTo = cap.maxMode === null ? modes.length : modes.indexOf(cap.maxMode) + 1;
  return (
    <Block title={localize('com_approvals_mode')} help={localize('com_approvals_mode_help')}>
      <span id={labelId} className="sr-only">
        {localize('com_approvals_mode')}
      </span>
      <Segmented
        labelledBy={labelId}
        label={localize('com_approvals_mode')}
        value={settings.mode}
        disabled={saving}
        options={modes.map((mode, index) => ({
          value: mode,
          label: localize(MODE_LABEL[mode]),
          disabled: index >= allowedUpTo,
        }))}
        onChange={(mode) => onChange(mode as ApprovalMode)}
      />
      <p className="text-text-secondary mt-2 text-sm" data-testid="mode-help">
        {localize(MODE_HELP[settings.mode])}
      </p>
      {cap.maxMode !== null ? (
        <p
          className="text-text-secondary mt-2 flex items-start gap-1.5 text-xs"
          data-testid="mode-cap"
        >
          <ShieldCheck aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {localize('com_approvals_cap_mode', { mode: localize(MODE_LABEL[cap.maxMode]) })}
        </p>
      ) : null}
      {limited.mode ? (
        <p
          className="text-status-warning mt-2 flex items-start gap-1.5 text-xs font-medium"
          data-testid="mode-limited"
        >
          <TriangleAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {localize('com_approvals_limited_mode', {
            chosen: localize(MODE_LABEL[settings.mode]),
            allowed: localize(MODE_LABEL[effective.mode]),
          })}
        </p>
      ) : null}
    </Block>
  );
}

/**
 * How the person's own assignments ask them for approval (LOR-1120), on their own settings page: omp's approval mode, the shell commands that always ask or never ask and the
 * folders that always ask. Saved at once, as a service call. The Settings service keeps it per person and holds it to their role: what the role does not allow is greyed
 * out and said, and a choice looser than the role allows is shown with what an assignment is actually started with.
 */
export default function ApprovalSection() {
  const localize = useLocalize();
  const approvals = useApprovals();
  const change = useChangeApprovals();
  const answer = approvals.data;
  const save = (fields: ApprovalChange) => change.mutate(fields);

  const anySet = answer ? Object.values(answer.set).some(Boolean) : false;
  const list = (field: ListField) => (next: string[]) => save({ [field]: next });
  const body = () => {
    if (approvals.isError) {
      return (
        <Callout tone="error">
          {problemText(approvals.error) || localize('com_tenant_settings_error')}
        </Callout>
      );
    }
    if (!answer) {
      return <AreaLoading />;
    }
    const { settings, cap, limited } = answer;
    const saving = change.isLoading;
    return (
      <>
        <Mode answer={answer} saving={saving} onChange={(mode) => save({ mode })} />
        <EntryList
          title={localize('com_approvals_ask')}
          help={localize('com_approvals_ask_help')}
          entries={settings.ask}
          addLabel={localize('com_approvals_ask_add')}
          placeholder="git push*"
          disabled={saving}
          onChange={list('ask')}
        />
        <EntryList
          title={localize('com_approvals_allow')}
          help={localize('com_approvals_allow_help')}
          entries={settings.allow}
          addLabel={localize('com_approvals_allow_add')}
          placeholder="pnpm test*"
          disabled={saving || !cap.allowPatterns}
          note={
            cap.allowPatterns
              ? undefined
              : [
                  localize('com_approvals_cap_allow'),
                  limited.allow ? localize('com_approvals_limited_allow') : '',
                ]
                  .join(' ')
                  .trim()
          }
          onChange={list('allow')}
        />
        <EntryList
          title={localize('com_approvals_folders')}
          help={localize('com_approvals_folders_help')}
          entries={settings.restrictedFolders}
          addLabel={localize('com_approvals_folders_add')}
          placeholder="~/secrets"
          disabled={saving}
          onChange={list('restrictedFolders')}
        />
        {change.isError ? (
          <div className="mt-4">
            <Callout tone="error">
              {problemText(change.error) || localize('com_tenant_settings_error')}
            </Callout>
          </div>
        ) : null}
        <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
          <p
            className="text-text-secondary min-w-0 flex-[1_1_16rem] text-xs"
            data-testid="approval-guards"
          >
            {localize('com_approvals_guards')}
          </p>
          {anySet ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={saving}
              onClick={() => save({ mode: null, ask: null, allow: null, restrictedFolders: null })}
            >
              {localize('com_approvals_reset')}
            </Button>
          ) : (
            <span className="text-text-secondary text-xs" data-testid="approval-default">
              {localize('com_approvals_default_note')}
            </span>
          )}
        </div>
      </>
    );
  };
  return (
    <div data-testid="person-approvals">
      <AreaIntro
        title={localize('com_settings_person_approvals')}
        text={localize('com_settings_person_approvals_text')}
      />
      <p className="text-text-secondary mb-5 text-xs" data-testid="person-saves">
        {localize('com_approvals_saves')}
      </p>
      {body()}
    </div>
  );
}

export type { ApprovalSettings };
