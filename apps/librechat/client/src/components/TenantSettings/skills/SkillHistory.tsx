import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn, formatWhen } from '~/utils';
import { Callout, DANGER, ENTER } from '../ui';
import { errorStatus, problemText } from '../useTenantSettings';
import { useTeamSkillHistory, useUndoTeamSkill } from '../useTeamSkills';
import type { TeamSkillHistoryEntry } from '../useTeamSkills';
import { actorLabel } from './rules';

function UndoControl({
  subject,
  confirming,
  busy,
  onAsk,
  onNo,
  onYes,
}: {
  subject: string;
  confirming: boolean;
  busy: boolean;
  onAsk: () => void;
  onNo: () => void;
  onYes: () => void;
}) {
  const localize = useLocalize();
  if (!confirming) {
    return (
      <Button
        type="button"
        variant="outline"
        className={DANGER}
        aria-label={localize('com_tenant_settings_skills_undo_label', { subject })}
        onClick={onAsk}
      >
        {localize('com_tenant_settings_undo_short')}
      </Button>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label={subject}>
      <span className="text-sm">
        {localize('com_tenant_settings_skills_undo_ask', { subject })}
      </span>
      <Button type="button" variant="outline" className={DANGER} loading={busy} onClick={onYes}>
        {localize('com_ui_yes')}
      </Button>
      <Button type="button" variant="outline" className="min-h-11" onClick={onNo}>
        {localize('com_ui_no')}
      </Button>
    </div>
  );
}

function EntryRow({
  entry,
  canWrite,
  confirming,
  busy,
  onAsk,
  onNo,
  onYes,
}: {
  entry: TeamSkillHistoryEntry;
  canWrite: boolean;
  confirming: boolean;
  busy: boolean;
  onAsk: () => void;
  onNo: () => void;
  onYes: () => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const who = actorLabel(entry.actor);
  const when = formatWhen(entry.at, i18n.language);
  return (
    <li className={cn('flex flex-col gap-2 py-4 sm:flex-row sm:items-start', ENTER)}>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium break-words">{entry.subject}</p>
        <p className="text-text-secondary mt-0.5 text-xs">
          {who ? localize('com_tenant_settings_skills_history_by', { who, when }) : when}
        </p>
        {entry.why ? (
          <p className="text-text-secondary mt-1 text-sm break-words">
            {localize('com_tenant_settings_skills_history_why', { why: entry.why })}
          </p>
        ) : null}
      </div>
      {canWrite ? (
        <UndoControl
          subject={entry.subject}
          confirming={confirming}
          busy={busy}
          onAsk={onAsk}
          onNo={onNo}
          onYes={onYes}
        />
      ) : null}
    </li>
  );
}

/** The commits of the team's skills in a fold under the list: what, by whom, when, why, and an Undo that reverts one. */
export function SkillHistory({ canWrite }: { canWrite: boolean }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [undone, setUndone] = useState(false);
  const id = useId();
  const history = useTeamSkillHistory(open);
  const undo = useUndoTeamSkill();

  const undoFailure = (): string => {
    if (errorStatus(undo.error) === 400) {
      return localize('com_tenant_settings_skills_undo_gone');
    }
    return problemText(undo.error) || localize('com_tenant_settings_error');
  };

  const list = () => {
    if (history.isLoading) {
      return (
        <p role="status" className="text-text-secondary text-sm">
          {localize('com_tenant_settings_loading')}
        </p>
      );
    }
    if (history.isError || !history.data) {
      return (
        <div>
          <Callout tone="error">
            {problemText(history.error) || localize('com_tenant_settings_skills_unavailable')}
          </Callout>
          <Button
            type="button"
            variant="outline"
            className="mt-3 min-h-11"
            onClick={() => void history.refetch()}
          >
            {localize('com_tenant_settings_retry')}
          </Button>
        </div>
      );
    }
    if (history.data.entries.length === 0) {
      return (
        <p className="text-text-secondary py-2 text-sm">
          {localize('com_tenant_settings_skills_history_empty')}
        </p>
      );
    }
    return (
      <ul className="divide-border-light divide-y">
        {history.data.entries.map((entry) => (
          <EntryRow
            key={entry.commit}
            entry={entry}
            canWrite={canWrite}
            confirming={confirming === entry.commit}
            busy={undo.isLoading}
            onAsk={() => {
              undo.reset();
              setUndone(false);
              setConfirming(entry.commit);
            }}
            onNo={() => setConfirming(null)}
            onYes={() =>
              undo.mutate(entry.commit, {
                onSuccess: () => {
                  setConfirming(null);
                  setUndone(true);
                },
                onError: () => setConfirming(null),
              })
            }
          />
        ))}
      </ul>
    );
  };

  return (
    <section className="border-border-light mt-8 rounded-lg border">
      <button
        type="button"
        className="hover:bg-surface-hover flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-4 text-left text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 motion-safe:transition-colors motion-safe:[transition-duration:120ms]"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <span>
          {localize('com_tenant_settings_skills_history')}
          <span className="text-text-secondary ml-2 text-xs font-normal">
            {localize('com_tenant_settings_skills_history_help')}
          </span>
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'text-text-secondary h-4 w-4 shrink-0 motion-safe:transition-transform motion-safe:[transition-duration:120ms]',
            open && 'rotate-180',
          )}
        />
      </button>
      {open ? (
        <div
          id={id}
          className={cn('border-border-light flex flex-col gap-3 border-t px-4 pt-3 pb-2', ENTER)}
        >
          {undone ? (
            <Callout tone="ok" role="status">
              {localize('com_tenant_settings_skills_undone')}
            </Callout>
          ) : null}
          {undo.isError ? <Callout tone="error">{undoFailure()}</Callout> : null}
          {list()}
        </div>
      ) : null}
    </section>
  );
}
