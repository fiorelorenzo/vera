import { Search } from 'lucide-react';
import { useLocalize } from '~/hooks';

/**
 * The search field of Impostazioni, above the list of sections: a word filters the sections to those that hold it, Enter opens the first, Escape clears it.
 * It sits on the page's own ground and is as tall as the other fields on a phone, a little lower on a desktop's narrow rail.
 */
export default function SettingsSearch({
  value,
  onChange,
  onSubmit,
  count,
}: {
  value: string;
  onChange: (next: string) => void;
  /** Open the first section that answers. */
  onSubmit: () => void;
  /** How many sections answer, said to a screen reader; absent while nothing is typed. */
  count?: number;
}) {
  const localize = useLocalize();
  return (
    <div className="relative mb-3">
      <Search
        aria-hidden="true"
        className="text-text-tertiary pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
      />
      <input
        type="search"
        value={value}
        maxLength={100}
        autoComplete="off"
        spellCheck={false}
        aria-label={localize('com_settings_search')}
        placeholder={localize('com_settings_search')}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onSubmit();
          } else if (e.key === 'Escape' && value !== '') {
            e.preventDefault();
            onChange('');
          }
        }}
        className="border-border-medium bg-surface-secondary text-text-primary focus-visible:outline-text-primary duration-motion-fast h-11 w-full min-w-0 rounded-lg border pr-3 pl-9 text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 md:h-9"
      />
      {count !== undefined ? (
        <p role="status" className="sr-only">
          {localize(
            count === 1 ? 'com_settings_search_count_one' : 'com_settings_search_count_other',
            {
              count,
            },
          )}
        </p>
      ) : null}
    </div>
  );
}
