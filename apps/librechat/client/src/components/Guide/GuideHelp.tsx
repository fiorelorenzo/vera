import useIsPerson from '~/utils/person';
import { CircleHelp } from 'lucide-react';
import { GUIDE_PLACES } from './places';
import type { GuidePlace } from './places';
import { useLocalize } from '~/hooks';
import { useOpenGuide } from './state';
import { cn } from '~/utils';

/** TENANT-ONLY. The small "?" beside a page, an area or a card: opens the guide's page about it over where the person is. */
export default function GuideHelp({ place, className }: { place: GuidePlace; className?: string }) {
  const localize = useLocalize();
  const open = useOpenGuide();
  /* The guide is about the installation's assistant and pages: somebody only in a team is not led to it. */
  const person = useIsPerson();
  if (person) {
    return null;
  }
  return (
    <button
      type="button"
      data-testid={`guide-help-${place}`}
      aria-label={localize('com_guide_help')}
      title={localize('com_guide_help')}
      aria-haspopup="dialog"
      className={cn(
        'text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-text-primary grid size-11 shrink-0 place-items-center rounded-lg focus-visible:ring-2 focus-visible:outline-none',
        className,
      )}
      onClick={(event) => open(GUIDE_PLACES[place], event.currentTarget)}
    >
      <CircleHelp className="size-5" aria-hidden="true" />
    </button>
  );
}
