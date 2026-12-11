import { memo, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getToolDisplayLabel } from '@librechat/chat';
import { ArrowUpRight, ChevronDown, Square } from 'lucide-react';
import { Shimmer, IconButton, StatusBadge, TooltipAnchor } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import type { Look } from '~/components/Status/vocabulary';
import { InlineMark } from '~/components/Loading';
import type { TaskRow, TaskRowDelivery, TaskRowStatus } from './rows';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { getRunStepDurationLabels, cn } from '~/utils';
import { Collapse } from '~/components/ui';
import { useLocalize } from '~/hooks';

const STATUS_KEYS: Record<TaskRowStatus, TranslationKeys> = {
  running: 'com_ui_background_tasks_running',
  stopping: 'com_ui_background_tasks_stopping',
  completed: 'com_ui_background_tasks_completed',
  error: 'com_ui_failed',
  cancelled: 'com_ui_cancelled',
};

const STATUS_LOOK: Partial<Record<TaskRowStatus, Look>> = {
  completed: LOOK.done,
  error: LOOK.failed,
  cancelled: LOOK.stopped,
};

const DELIVERY_KEYS: Record<TaskRowDelivery, TranslationKeys> = {
  pending: 'com_ui_background_tasks_result_pending',
  failed: 'com_ui_background_tasks_result_undelivered',
};

const DELIVERY_LOOK: Record<TaskRowDelivery, Look> = {
  pending: LOOK.waiting,
  failed: LOOK.attention,
};

function TaskCard({
  row,
  now,
  canStop,
  isStopping,
  onStop,
  portalElement,
  onJump,
}: {
  row: TaskRow;
  now: number;
  canStop: boolean;
  isStopping: boolean;
  onStop: (row: TaskRow) => void;
  portalElement: HTMLElement | null;
  onJump: (row: TaskRow) => boolean;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const detailId = useId();
  const [open, setOpen] = useState(false);
  const [visited, setVisited] = useState(false);
  const [jumpUnavailable, setJumpUnavailable] = useState(false);
  const active = row.status === 'running' || row.status === 'stopping';
  const kindLabel =
    row.kind === 'subagent'
      ? localize('com_ui_background_tasks_subagent')
      : getToolDisplayLabel(row.name, localize);
  const title = row.title ?? (row.kind === 'subagent' ? row.name : kindLabel);
  const end = active ? now : row.settledAt;
  const duration =
    row.startedAt != null && end != null
      ? getRunStepDurationLabels(Math.max(0, end - row.startedAt), i18n.language)
      : undefined;
  const stopLabel = localize('com_ui_background_tasks_stop');
  const expandable = row.detail != null;
  const openLabel = localize(
    row.kind === 'subagent'
      ? 'com_ui_background_tasks_open_subagent'
      : 'com_ui_background_tasks_go_to_tool',
  );

  return (
    <li className="bg-surface-tertiary rounded-lg px-3 py-2" data-testid="background-task-row">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {expandable ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={detailId}
              onClick={() => {
                setVisited(true);
                setOpen((value) => !value);
              }}
              className="text-text-primary focus-visible:ring-focus-control flex max-w-full items-start gap-1 rounded text-start text-sm focus-visible:ring-2 focus-visible:outline-none"
            >
              <span className="line-clamp-2 break-words">
                <Shimmer active={active}>{title}</Shimmer>
              </span>
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  'text-text-secondary mt-1 size-3.5 shrink-0 transition-transform motion-reduce:transition-none',
                  open && 'rotate-180',
                )}
              />
            </button>
          ) : (
            <p className="text-text-primary line-clamp-2 text-sm break-words">
              <Shimmer active={active}>{title}</Shimmer>
            </p>
          )}
          <p className="text-text-secondary mt-0.5 flex items-center gap-2 text-xs">
            {title !== kindLabel && <span className="font-medium">{kindLabel}</span>}
            {active ? null : (
              <StatusBadge
                {...(STATUS_LOOK[row.status] ?? LOOK.unknown)}
                label={localize(STATUS_KEYS[row.status])}
              />
            )}
            {row.status === 'stopping' && <span>{localize(STATUS_KEYS.stopping)}</span>}
            {row.delivery != null && (
              <StatusBadge
                {...DELIVERY_LOOK[row.delivery]}
                data-testid="background-task-delivery"
                label={localize(DELIVERY_KEYS[row.delivery])}
              />
            )}
            {duration != null && (
              <span
                className="tabular-nums"
                aria-label={localize(duration.announcedKey, duration.announcedValues)}
              >
                {localize(duration.key, duration.values)}
              </span>
            )}
          </p>
        </div>
        <TooltipAnchor
          description={openLabel}
          portalElement={portalElement}
          render={
            <IconButton
              variant="ghost"
              size="xs"
              shape="inset"
              label={`${openLabel}: ${title}`}
              onClick={() => setJumpUnavailable(!onJump(row))}
            >
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </IconButton>
          }
        />
        {row.status === 'running' && canStop && (
          <TooltipAnchor
            description={stopLabel}
            portalElement={portalElement}
            render={
              <IconButton
                type="button"
                variant="primary"
                size="xs"
                shape="inset"
                label={`${stopLabel}: ${title}`}
                disabled={isStopping}
                onClick={() => onStop(row)}
              >
                <Square className="size-3 fill-current" aria-hidden="true" />
              </IconButton>
            }
          />
        )}
        {row.status === 'stopping' && <InlineMark className="text-text-secondary shrink-0" />}
      </div>
      {expandable && (
        <Collapse open={open}>
          {visited && (
            <pre
              id={detailId}
              className="bg-surface-primary text-text-primary mt-2 max-h-48 overflow-auto rounded-md p-2 font-mono text-xs break-words whitespace-pre-wrap"
            >
              {row.detail}
            </pre>
          )}
        </Collapse>
      )}
      {jumpUnavailable && (
        <p role="status" className="text-text-secondary mt-1 text-xs">
          {localize(
            row.kind === 'subagent'
              ? 'com_ui_background_tasks_subagent_unavailable'
              : 'com_ui_background_tasks_tool_unavailable',
          )}
        </p>
      )}
    </li>
  );
}

export default memo(TaskCard);
