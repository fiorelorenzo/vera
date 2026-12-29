import { X } from 'lucide-react';
import {
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@librechat/client';
import type { AccessRoleIds, TPrincipal } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import type { ResourceConfig } from '~/utils/resources';
import PrincipalAvatar from './PrincipalAvatar';
import { useLocalize } from '~/hooks';

const rowClass =
  'border-border-light flex min-h-11 items-center gap-3 border-b py-1 last:border-b-0';

/** The first row of a list whose owner is not one of the grants. */
export function OwnerRow({ testId }: { testId: string }) {
  const localize = useLocalize();
  return (
    <li data-testid={testId} className={`${rowClass} text-text-primary text-sm font-medium`}>
      {localize('com_audience_owner')}
    </li>
  );
}

/** One person or role that has the thing, with what the row offers (a level or a removal) at its end. */
export function PersonRow({
  principal,
  name,
  detail,
  testId,
  children,
}: {
  principal: TPrincipal;
  name: string;
  detail?: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <li data-testid={testId} className={rowClass}>
      <PrincipalAvatar principal={principal} size="sm" />
      <span className="min-w-0 flex-1">
        <span className="text-text-primary block truncate text-sm font-medium">{name}</span>
        {detail ? (
          <span className="text-text-secondary block truncate text-xs">{detail}</span>
        ) : null}
      </span>
      {children}
    </li>
  );
}

export function RemoveButton({
  name,
  disabled,
  onRemove,
  testId,
}: {
  name: string;
  disabled: boolean;
  onRemove: () => void;
  testId?: string;
}) {
  const localize = useLocalize();
  const label = localize('com_audience_remove', { name });
  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onRemove}
      data-testid={testId}
      className="size-9 shrink-0 max-md:size-11"
    >
      <X className="size-4" aria-hidden="true" />
    </Button>
  );
}

export type Level = { id: AccessRoleIds; label: TranslationKeys };

/** The levels a kind has, from least to most. */
export function levelsOf(config: ResourceConfig): Level[] {
  const levels: Level[] = [
    { id: config.defaultViewerRoleId, label: 'com_audience_level_read' },
    { id: config.defaultEditorRoleId, label: 'com_audience_level_edit' },
  ];
  if (config.defaultOwnerRoleId != null) {
    levels.push({ id: config.defaultOwnerRoleId, label: 'com_audience_level_owner' });
  }
  return levels;
}

const REMOVE = 'remove';

/** What a person can do, and for a named one the way to take the access back. */
export function LevelSelect({
  levels,
  value,
  label,
  disabled,
  onChange,
  onRemove,
  none = false,
  testId,
}: {
  levels: Level[];
  value: AccessRoleIds | undefined;
  label: string;
  disabled: boolean;
  onChange: (role: AccessRoleIds) => void;
  onRemove?: () => void;
  /** For a row that stays listed without access (a team): "No access" is one of its values. */
  none?: boolean;
  testId: string;
}) {
  const localize = useLocalize();
  const current = levels.find((level) => level.id === value);
  let shown: string | null = current ? localize(current.label) : null;
  if (none && value == null) {
    shown = localize('com_audience_level_none');
  }
  return (
    <Select
      value={value ?? (none ? REMOVE : '')}
      disabled={disabled}
      onValueChange={(next) => (next === REMOVE ? onRemove?.() : onChange(next as AccessRoleIds))}
    >
      <SelectTrigger
        aria-label={label}
        data-testid={testId}
        className="h-9 w-auto shrink-0 max-md:h-11"
      >
        <SelectValue>{shown}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {none ? (
          <SelectItem value={REMOVE} data-testid={`${testId}-none`}>
            {localize('com_audience_level_none')}
          </SelectItem>
        ) : null}
        {levels.map((level) => (
          <SelectItem key={level.id} value={level.id} data-testid={`${testId}-${level.id}`}>
            {localize(level.label)}
          </SelectItem>
        ))}
        {onRemove != null && !none ? (
          <>
            <SelectSeparator />
            <SelectItem value={REMOVE} data-testid={`${testId}-remove`}>
              {localize('com_audience_remove_access')}
            </SelectItem>
          </>
        ) : null}
      </SelectContent>
    </Select>
  );
}
