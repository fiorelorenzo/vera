import { useEffect } from 'react';
import { useBlocker } from 'react-router-dom';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { StepDialog } from './ui';

/**
 * Asks before the person leaves Impostazioni with changes still in the bar: another page of the app (the router's own navigation) and closing or
 * reloading the tab (the browser's own prompt) both lose them. Moving between areas keeps the same address path, so it never asks: the bar holds
 * the changes across areas. While a save is running nothing may be discarded, since leaving would drop the part of it still to be sent; the dialog
 * then only offers to stay, and lets the person go by itself once the save has emptied the bar.
 */
export function LeaveGuard({ count, saving }: { count: number; saving: boolean }) {
  const localize = useLocalize();
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      count > 0 && currentLocation.pathname !== nextLocation.pathname,
  );
  const blocked = blocker.state === 'blocked';
  useEffect(() => {
    if (blocked && count === 0) blocker.proceed();
  }, [blocked, count, blocker]);
  useEffect(() => {
    if (count === 0) return undefined;
    const ask = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Older engines still need a value to show their prompt.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [count]);
  if (!blocked || count === 0) return null;
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) blocker.reset();
      }}
      title={localize('com_tenant_settings_leave_title')}
      step={0}
      steps={1}
      footer={
        <>
          {saving ? null : (
            <Button
              type="button"
              variant="outline"
              className="mr-auto min-h-11"
              onClick={() => blocker.proceed()}
            >
              {localize('com_tenant_settings_leave_discard')}
            </Button>
          )}
          <Button type="button" className="min-h-11" onClick={() => blocker.reset()}>
            {localize('com_tenant_settings_leave_stay')}
          </Button>
        </>
      }
    >
      <p className="text-sm" data-testid="leave-guard">
        {saving
          ? localize('com_tenant_settings_leave_saving')
          : localize(
              count === 1
                ? 'com_tenant_settings_leave_text_one'
                : 'com_tenant_settings_leave_text_other',
              { count },
            )}
      </p>
    </StepDialog>
  );
}
