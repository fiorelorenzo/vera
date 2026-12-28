import { ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';
import { useLocalize } from '~/hooks';

/** The less used choices of a panel, closed until asked for. */
export default function AudienceFold({ children }: { children: ReactNode }) {
  const localize = useLocalize();
  return (
    <details data-testid="audience-more" className="group border-border-light border-t">
      <summary className="text-text-secondary hover:text-text-primary focus-visible:ring-ring-primary flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-md text-sm font-medium focus-visible:ring-2 focus-visible:outline-none [&::-webkit-details-marker]:hidden">
        {localize('com_audience_more')}
        <ChevronDown
          className="size-4 group-open:rotate-180 motion-safe:transition-transform"
          aria-hidden="true"
        />
      </summary>
      <div className="flex flex-col gap-3 pt-1">{children}</div>
    </details>
  );
}
