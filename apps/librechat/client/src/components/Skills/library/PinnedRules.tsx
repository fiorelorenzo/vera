import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ShieldCheck } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { RULES_PATH } from './model';

/**
 * The first entry of the Skills list: the always-on rules, with a badge counting the proposals that wait for the person's yes. The rules
 * have no page of their own (docs/develop/decisions.md, 2026-11-20): this opens them in the page's main pane.
 */
export function PinnedRules({
  active,
  proposals,
  unreachable = false,
  description,
  detail,
  actionLabel,
}: {
  active: boolean;
  proposals: number;
  /** The skills service did not answer: the entry stays, and says so instead of counting. */
  unreachable?: boolean;
  /** The page's row says what the rules are in a second line (the sidebar's entry has no room for it). */
  description?: string;
  /**
   * The panel's third line, the text's size: its height is held while it is empty, and the badge sits on it, so neither moves the
   * entry when it arrives.
   */
  detail?: string;
  /** And names what pressing it does ("Rivedi"), at its right end. */
  actionLabel?: string;
}) {
  const localize = useLocalize();
  let badge: ReactNode = null;
  if (unreachable) {
    badge = (
      <span className="border-status-error-border bg-status-error-subtle text-status-error shrink-0 rounded-md border px-1.5 py-0.5 text-xs font-medium">
        {localize('com_skills_rules_unreachable')}
      </span>
    );
  } else if (proposals > 0) {
    badge = (
      <span
        data-testid="rules-badge"
        className="border-status-warning-border bg-status-warning-subtle text-status-warning shrink-0 rounded-md border px-1.5 py-0.5 text-xs font-medium"
      >
        {localize(proposals === 1 ? 'com_skills_rules_badge_one' : 'com_skills_rules_badge_other', {
          total: proposals,
        })}
      </span>
    );
  }
  return (
    <Link
      to={RULES_PATH}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'border-border-light text-text-primary flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-sm font-medium',
        'focus-visible:outline-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2',
        active ? 'bg-surface-active' : 'bg-surface-secondary hover:bg-surface-hover',
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <ShieldCheck className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{localize('com_skills_rules_pinned')}</span>
          {description ? (
            <span className="text-text-secondary block truncate text-xs font-normal">
              {description}
            </span>
          ) : null}
          {detail !== undefined ? (
            <span className="text-text-secondary flex min-h-6 items-center justify-between gap-2 text-xs font-normal">
              <span className="truncate">{detail}</span>
              {badge}
            </span>
          ) : null}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-3">
        {detail === undefined ? badge : null}
        {actionLabel ? (
          <span className="text-sm font-semibold underline">{actionLabel}</span>
        ) : null}
      </span>
    </Link>
  );
}
