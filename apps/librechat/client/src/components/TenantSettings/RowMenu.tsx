import { Fragment } from 'react';
import { EllipsisVertical } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@librechat/client';
import { useLocalize } from '~/hooks';

export type RowMenuItem = {
  id: string;
  label: string;
  icon?: LucideIcon;
  onSelect: () => void;
  /** A delete or a removal: red in the menu, and confirmed in a dialog by the caller before it does anything. */
  destructive?: boolean;
  disabled?: boolean;
};

/**
 * The three-dot menu of a table row (2026-12-01, one frame): a row shows its one neutral main action and puts the others here, destructive ones in red.
 * Choosing an item only asks; a removal or an undo is confirmed in a dialog first, never done from the menu. The trigger is named for its row so a screen
 * reader hears which row's actions it opens, and is 44 px square.
 */
export function RowMenu({
  subject,
  items,
  testId,
  tabIndex,
}: {
  /** What the row is, in a few words: "Google personale". */
  subject: string;
  items: RowMenuItem[];
  testId?: string;
  /** For a row in a list with one tab stop (a tree): only the stop's menu is in the tab order. */
  tabIndex?: number;
}) {
  const localize = useLocalize();
  if (items.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="subtle"
          size="icon"
          className="size-11 shrink-0"
          data-testid={testId}
          tabIndex={tabIndex}
          aria-label={localize('com_tenant_settings_row_menu_label', { name: subject })}
        >
          <EllipsisVertical aria-hidden="true" className="h-5 w-5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        {items.map((item, at) => {
          const Icon = item.icon;
          return (
            <Fragment key={item.id}>
              {/* The destructive item stands apart from the rest, a rule above it. */}
              {item.destructive && at > 0 && !items[at - 1].destructive ? (
                <DropdownMenuSeparator />
              ) : null}
              <DropdownMenuItem
                variant={item.destructive ? 'destructive' : 'default'}
                disabled={item.disabled}
                data-testid={testId ? `${testId}-${item.id}` : undefined}
                className="min-h-11 px-3 text-sm md:min-h-9"
                onSelect={item.onSelect}
              >
                {Icon ? <Icon aria-hidden="true" /> : null}
                {item.label}
              </DropdownMenuItem>
            </Fragment>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
