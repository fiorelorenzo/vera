import useLang from '~/hooks/useLang';
import { formatDay, formatWhen } from '~/utils/format';
import type { DateInput } from '~/utils/format';

/** A moment in the one format of the head ("oggi 14:32", "2 nov"), for a table cell or a line that has no language at hand. */
export function When({ value }: { value: DateInput }) {
  return <>{formatWhen(value, useLang())}</>;
}

/** A calendar day in the one format of the head ("2 nov", "2 nov 2025"), for a table cell or a line that has no language at hand. */
export function Day({ value }: { value: DateInput }) {
  return <>{formatDay(value, useLang())}</>;
}
