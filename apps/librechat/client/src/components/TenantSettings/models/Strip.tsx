import { CircleCheck, OctagonAlert, TriangleAlert } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import type { Attention, Section } from './pool';

const SHOWN = 5;

/**
 * The one line at the top of the merged Models area (LOR-725): everything that needs the administrator, worst first, each naming the
 * row that set it and a way to it. Never a percentage and never a cost: those live in the account's row and in the spend table, and a
 * figure drawn in two places would one day disagree.
 */
export function Strip({ items, onGo }: { items: Attention[]; onGo: (section: Section) => void }) {
  const t = useLocalize();
  if (items.length === 0) {
    return (
      <p
        role="status"
        data-testid="pool-strip"
        className="border-status-success-border bg-status-success-subtle text-text-primary mb-4 flex items-center gap-2 rounded-lg border px-3 py-2 text-sm"
      >
        <CircleCheck aria-hidden="true" className="text-status-success h-4 w-4 shrink-0" />
        {t('com_tenant_settings_pool_strip_ok')}
      </p>
    );
  }
  const worst = items.some((item) => item.level === 'error');
  const shown = items.slice(0, SHOWN);
  return (
    <section
      aria-label={t('com_tenant_settings_pool_strip_label')}
      data-testid="pool-strip"
      className={cn(
        'text-text-primary mb-4 rounded-lg border px-3 py-2 text-sm',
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
        {shown.map((item) => (
          <li
            key={item.id}
            className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5"
          >
            <span className="min-w-0 flex-[1_1_16rem] py-2 break-words">
              {t(item.key, item.values)}
            </span>
            <Button
              type="button"
              variant="ghost"
              className="min-h-11 px-2 text-sm font-medium underline underline-offset-2 hover:bg-transparent"
              onClick={() => onGo(item.section)}
            >
              {t('com_tenant_settings_pool_strip_go')}
            </Button>
          </li>
        ))}
      </ul>
      {items.length > shown.length ? (
        <p className="text-text-secondary py-1 text-xs">
          {t('com_tenant_settings_pool_strip_more', { count: items.length - shown.length })}
        </p>
      ) : null}
    </section>
  );
}
