import { useRecoilValue } from 'recoil';
import { cn, formatNumber } from '~/utils';
import { Swatch } from '../MemoryMap/Swatch';
import store from '~/store';

export const ROW_BOX =
  'flex min-h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-sm lg:min-h-9';

/** One choosable line of the column: a swatch where the map has a colour for it, a name and, when the server gave one, a number. */
export function ColumnRow({
  name,
  title,
  count,
  colour,
  on,
  onClick,
  testId,
}: {
  name: string;
  title?: string;
  count: number | null;
  colour?: string | null;
  on: boolean;
  onClick: () => void;
  testId: string;
}) {
  const lang = useRecoilValue(store.lang);
  return (
    <button
      type="button"
      aria-pressed={on}
      title={title}
      data-testid={testId}
      onClick={onClick}
      className={cn(
        ROW_BOX,
        'duration-motion-fast focus-visible:ring-text-primary text-left transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset',
        on ? 'bg-surface-active-alt font-semibold' : 'hover:bg-surface-hover',
      )}
    >
      {colour ? <Swatch colour={colour} /> : null}
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {count != null ? (
        <span className="text-text-secondary text-xs font-normal tabular-nums">
          {formatNumber(count, lang)}
        </span>
      ) : null}
    </button>
  );
}
