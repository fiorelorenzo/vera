import { forwardRef } from 'react';
import { AlertCircle, ChevronDown, Globe, Lock, Users } from 'lucide-react';
import type {
  ButtonHTMLAttributes,
  ForwardRefExoticComponent,
  ReactNode,
  RefAttributes,
} from 'react';
import type { Audience } from './audience';
import PrincipalAvatar from './PrincipalAvatar';
import usePrincipalName from './usePrincipalName';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  audience: Audience;
  /** The name of the thing, for the accessible name. */
  name: string;
  /** In a phone's header the state's icon stands alone; the accessible name still says it in full. */
  compact?: boolean;
};

const iconClass = 'size-4 shrink-0';

/**
 * The one control that says who sees a thing, and opens the panel that changes it. It keeps its place while that is not
 * known yet, so nothing false is said. Only a public link, which opens without signing in, has a colour.
 */
const AudienceButton: ForwardRefExoticComponent<Props & RefAttributes<HTMLButtonElement>> =
  forwardRef<HTMLButtonElement, Props>(function AudienceButton(
    { audience, name, compact = false, className, ...props },
    ref,
  ) {
    const localize = useLocalize();
    const principalName = usePrincipalName();
    let icon: ReactNode = null;
    let state = '';
    switch (audience.kind) {
      case 'private':
        icon = <Lock className={iconClass} aria-hidden="true" />;
        state = localize('com_audience_private');
        break;
      case 'people': {
        const first = principalName(audience.first);
        icon =
          audience.others === 0 ? (
            <PrincipalAvatar principal={audience.first} size="sm" className="-ms-0.5" />
          ) : (
            <Users className={iconClass} aria-hidden="true" />
          );
        state =
          audience.others === 0
            ? first
            : localize('com_audience_and_others', { name: first, count: audience.others });
        break;
      }
      case 'everyone':
        icon = <Users className={iconClass} aria-hidden="true" />;
        state = localize('com_audience_everyone');
        break;
      case 'link':
        icon = <Globe className={iconClass} aria-hidden="true" />;
        state = localize('com_audience_link');
        break;
      case 'failed':
        icon = <AlertCircle className="text-status-error size-4 shrink-0" aria-hidden="true" />;
        break;
    }
    let label = localize('com_audience_title', { name });
    if (audience.kind === 'failed') {
      label = localize(
        audience.retry == null ? 'com_audience_failed' : 'com_audience_failed_retry',
        { name },
      );
    } else if (state !== '') {
      label = localize('com_audience_button', { name, state });
    }
    return (
      <button
        ref={ref}
        type="button"
        aria-label={label}
        aria-busy={audience.kind === 'unknown'}
        title={label}
        data-testid="audience-button"
        data-state-audience={audience.kind}
        className={cn(
          'rounded-theme-control focus-visible:ring-ring-primary inline-flex h-9 max-w-64 min-w-0 shrink items-center gap-1.5 border px-2.5 text-sm font-medium focus-visible:ring-2 focus-visible:outline-none max-md:h-11 max-md:max-w-[min(14rem,34vw)]',
          audience.kind === 'link'
            ? 'border-status-warning-border bg-status-warning-subtle text-status-warning'
            : 'border-border-light bg-presentation text-text-primary hover:bg-surface-active-alt aria-expanded:bg-surface-active-alt',
          compact && 'max-sm:size-11 max-sm:shrink-0 max-sm:justify-center max-sm:px-0',
          className,
        )}
        {...props}
      >
        {icon}
        {audience.kind === 'unknown' ? (
          <span className={cn('w-14', compact && 'max-sm:hidden')} aria-hidden="true" />
        ) : (
          state !== '' && (
            <span className={cn('min-w-0 truncate', compact && 'max-sm:hidden')}>{state}</span>
          )
        )}
        <ChevronDown
          className={cn(
            'size-3.5 shrink-0',
            audience.kind !== 'link' && 'text-text-secondary',
            compact && 'max-sm:hidden',
          )}
          aria-hidden="true"
        />
      </button>
    );
  });

export default AudienceButton;
