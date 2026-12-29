import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import { useClearInstructionHistoryMutation, useInstructionHistory } from '~/data-provider';
import { formatDay } from '~/utils/format';
import useLang from '~/hooks/useLang';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/**
 * TENANT-ONLY: what the instructions of a team's project said before each of the last changes, newest first. Using one puts its
 * text back in the field, to be read and saved like any change: nothing reaches anybody's turn until then.
 */
export default function ProjectInstructionHistory({
  projectId,
  open,
  disabled,
  owner,
  onUse,
}: {
  projectId: string;
  /** The dialog it sits in. */
  open: boolean;
  disabled: boolean;
  /** The project is the reader's own: they may empty the versions. */
  owner: boolean;
  onUse: (text: string) => void;
}) {
  const localize = useLocalize();
  const lang = useLang();
  const [expanded, setExpanded] = useState(false);
  const [asking, setAsking] = useState(false);
  const clear = useClearInstructionHistoryMutation(projectId);
  const query = useInstructionHistory(projectId, open && expanded);
  const history = query.data?.history;

  return (
    <div className="border-border-light border-t pt-2">
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="section-action"
          size="sm"
          className="max-md:min-h-11"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {localize('com_ui_project_instruction_history')}
          <ChevronDown
            className={cn('size-3.5 transition-transform', expanded ? '' : '-rotate-90')}
            aria-hidden="true"
          />
        </Button>
        {owner && expanded && !asking && history != null && history.length > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-md:min-h-11"
            disabled={disabled}
            onClick={() => setAsking(true)}
          >
            {localize('com_ui_project_instruction_clear')}
          </Button>
        ) : null}
      </div>
      {asking ? (
        <div role="group" className="flex flex-wrap items-center gap-2 py-2">
          <p className="text-text-primary min-w-0 flex-1 text-sm">
            {localize('com_ui_project_instruction_clear_ask')}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            onClick={() => setAsking(false)}
          >
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            className="max-md:min-h-11"
            disabled={clear.isLoading}
            onClick={() => clear.mutate(undefined, { onSuccess: () => setAsking(false) })}
          >
            {localize('com_ui_project_instruction_clear_confirm')}
          </Button>
        </div>
      ) : null}
      {clear.isError ? (
        <p role="alert" className="text-text-secondary text-xs">
          {localize('com_ui_project_instruction_clear_failed')}
        </p>
      ) : null}
      {owner && expanded && query.data?.teamHeld ? (
        <p className="text-text-secondary text-xs">
          {localize('com_ui_project_instruction_readers')}
        </p>
      ) : null}
      {expanded && query.isLoading ? <Spinner className="size-4" /> : null}
      {expanded && query.isError ? (
        <p role="alert" className="text-text-secondary text-xs">
          {localize('com_ui_project_instruction_failed')}
        </p>
      ) : null}
      {expanded && history?.length === 0 ? (
        <p className="text-text-secondary text-xs">{localize('com_ui_project_instruction_none')}</p>
      ) : null}
      {expanded && history != null && history.length > 0 ? (
        <ul className="flex max-h-[clamp(8rem,24dvh,12rem)] flex-col overflow-y-auto">
          {history.map((change) => {
            const date = formatDay(change.at, lang) ?? '';
            let who = localize('com_ui_project_instruction_by_gone', { date });
            if (change.mine) {
              who = localize('com_ui_project_instruction_by_you', { date });
            } else if (change.by !== '') {
              who = localize('com_ui_project_instruction_by', { name: change.by, date });
            }
            return (
              <li
                key={`${change.at}-${change.by}`}
                className="border-border-light flex items-start gap-3 border-b py-2 last:border-b-0"
              >
                <span className="min-w-0 flex-1">
                  <span className="text-text-secondary block text-xs">{who}</span>
                  <span className="text-text-primary line-clamp-2 text-sm wrap-anywhere whitespace-pre-wrap">
                    {change.text || localize('com_ui_project_instruction_empty')}
                  </span>
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0 max-md:min-h-11"
                  disabled={disabled}
                  onClick={() => onUse(change.text)}
                >
                  {localize('com_ui_project_instruction_use')}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
