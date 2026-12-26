/** TENANT-ONLY. The closed "Details" of a question: what is behind it opens and closes under one quiet 44 px line. */
import { useId } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export default function Details({
  open,
  onToggle,
  testId,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  testId: string;
  children: ReactNode;
}): ReactNode {
  const localize = useLocalize();
  const id = useId();
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
        data-testid={`${testId}-toggle`}
        className="text-text-secondary hover:text-text-primary focus-visible:ring-ring-primary flex min-h-11 w-full items-center gap-1 px-4 text-left text-sm focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
      >
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'duration-motion-enter size-4 transition-transform motion-reduce:transition-none',
            !open && '-rotate-90',
          )}
        />
        {localize(open ? 'com_ui_yes_card_details_hide' : 'com_ui_yes_card_details')}
      </button>
      <div id={id} hidden={!open} data-testid={testId}>
        <div className="px-4 pb-3">{children}</div>
      </div>
    </>
  );
}
