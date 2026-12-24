import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
// TENANT-ONLY: the one filter by where a skill arrives, on the Skills page and in its sidebar panel.
import { SELECT } from '~/components/TenantSettings/ui';
import { destinationOptions } from './destinations';
import type { Directory } from './directory';
import type { Destination } from './model';

export function DestinationSelect({
  value,
  directory,
  onChange,
  disabled = false,
  className,
}: {
  value: Destination;
  directory: Directory;
  onChange: (value: Destination) => void;
  disabled?: boolean;
  className?: string;
}) {
  const localize = useLocalize();
  return (
    <select
      aria-label={localize('com_skills_filter_dest_label')}
      className={cn(SELECT, className)}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value as Destination)}
    >
      {destinationOptions(localize, directory).map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
