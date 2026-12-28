/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The level of one service: closed it reads as the level chosen, open it lists every level with one line under its name. A
 * level the head does not offer is there but cannot be chosen, with why under it; the keyboard still reaches it.
 */
import * as Ariakit from '@ariakit/react';
import { Check } from 'lucide-react';
import type { AgentLevel } from '~/data-provider';
import { LEVELS, LEVEL_NAMES, LEVEL_TEXTS, REASONS } from './sheetWords';
import { useLocalize } from '~/hooks';

const OFF = 'off';

const ITEM =
  'flex cursor-pointer items-start gap-2 rounded-lg px-3 py-2 outline-none data-[active-item]:bg-surface-hover aria-disabled:cursor-default';

export default function LevelMenu({
  label,
  describedBy,
  value,
  levels,
  missing,
  onChange,
  testId,
}: {
  /** What the menu chooses, for the screen reader. */
  label: string;
  describedBy: string;
  value: AgentLevel | undefined;
  /** The levels the service can be given now, and why each other one cannot. */
  levels: AgentLevel[];
  missing: Partial<Record<AgentLevel, string>>;
  onChange: (level: AgentLevel | null) => void;
  testId: string;
}) {
  const localize = useLocalize();
  return (
    <Ariakit.SelectProvider
      value={value ?? OFF}
      setValue={(next) => onChange(next === OFF ? null : (next as AgentLevel))}
    >
      <Ariakit.Select
        aria-label={label}
        aria-describedby={describedBy}
        data-testid={testId}
        className="border-border-control text-text-primary hover:bg-surface-hover focus-visible:ring-ring-primary rounded-theme-control inline-flex min-h-11 min-w-40 items-center justify-between gap-2 border bg-transparent px-3 text-sm outline-none focus-visible:ring-2"
      >
        <span className="truncate">
          {localize(value ? LEVEL_NAMES[value] : 'com_own_agents_level_off')}
        </span>
        <Ariakit.SelectArrow className="shrink-0" />
      </Ariakit.Select>
      <Ariakit.SelectPopover
        portal
        gutter={4}
        unmountOnHide
        className="popover-ui z-40 w-72 text-sm"
      >
        {[undefined, ...LEVELS].map((level) => {
          const offered = level === undefined || levels.includes(level);
          let line: string | undefined;
          if (level !== undefined) {
            line = localize(
              offered
                ? LEVEL_TEXTS[level]
                : (REASONS[missing[level] ?? ''] ?? 'com_own_agents_unavailable'),
            );
          }
          return (
            <Ariakit.SelectItem
              key={level ?? OFF}
              value={level ?? OFF}
              disabled={!offered}
              accessibleWhenDisabled
              className={ITEM}
            >
              <span className="min-w-0 flex-1">
                <span
                  className={
                    offered ? 'block font-medium' : 'text-text-secondary block font-medium'
                  }
                >
                  {localize(level ? LEVEL_NAMES[level] : 'com_own_agents_level_off')}
                </span>
                {line ? <span className="text-text-secondary block text-xs">{line}</span> : null}
              </span>
              {level === value ? (
                <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              ) : null}
            </Ariakit.SelectItem>
          );
        })}
      </Ariakit.SelectPopover>
    </Ariakit.SelectProvider>
  );
}
