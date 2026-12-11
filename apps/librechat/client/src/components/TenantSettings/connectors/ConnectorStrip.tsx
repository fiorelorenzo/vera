import { OctagonAlert, TriangleAlert } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import type { Attention } from './attention';

const SHOWN = 5;

const BUTTON = {
  finish: 'com_tenant_settings_cw_finish_row',
  show: 'com_tenant_settings_pool_strip_go',
} as const;

/**
 * The strip over the Connectors list (LOR-797): what needs the person, worst first, each item naming its row and a way to it (finish a
 * sign-in, or go to the row). Absent when nothing needs them, so a quiet page stays quiet.
 */
export function ConnectorStrip({
  items,
  onFinish,
}: {
  items: Attention[];
  onFinish: (server: string) => void;
}) {
  const t = useLocalize();
  if (items.length === 0) return null;
  const worst = items.some((item) => item.level === 'error');
  const shown = items.slice(0, SHOWN);
  const show = (row: string) => {
    const target = document.querySelector<HTMLElement>(`[data-testid="${row}"]`);
    target?.scrollIntoView?.({ block: 'center' });
  };
  return (
    <section
      aria-label={t('com_tenant_settings_pool_strip_label')}
      data-testid="connectors-strip"
      className={cn(
        'text-text-primary mb-6 rounded-lg border px-3 py-2 text-sm',
        worst
          ? 'border-status-error-border bg-status-error-subtle'
          : 'border-status-warning-border bg-status-warning-subtle',
      )}
    >
      <p role="status" className="flex items-center gap-2 font-semibold">
        {worst ? (
          <OctagonAlert aria-hidden="true" className="text-status-error h-4 w-4 shrink-0" />
        ) : (
          <TriangleAlert aria-hidden="true" className="text-status-warning h-4 w-4 shrink-0" />
        )}
        {t('com_tenant_settings_pool_strip_count', { count: items.length })}
      </p>
      <ul className="divide-border-light mt-1 divide-y">
        {shown.map((item) => {
          const { action } = item;
          return (
            <li
              key={item.id}
              data-testid={`strip-${item.id}`}
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5"
            >
              <span className="min-w-0 flex-[1_1_16rem] py-2 break-words">
                {t(item.key, item.values)}
              </span>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 px-2 text-sm font-medium underline underline-offset-2 hover:bg-transparent"
                onClick={() => {
                  if (action.kind === 'finish') onFinish(action.server);
                  else show(item.row);
                }}
              >
                {t(BUTTON[action.kind])}
              </Button>
            </li>
          );
        })}
      </ul>
      {items.length > shown.length ? (
        <p className="text-text-secondary py-1 text-xs">
          {t('com_tenant_settings_pool_strip_more', { count: items.length - shown.length })}
        </p>
      ) : null}
    </section>
  );
}
