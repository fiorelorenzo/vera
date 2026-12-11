/**
 * TENANT-ONLY. What the composer shows while a composed card waits (LOR-994, the 2026-12-01 action card row): one line, "Vera waits for
 * your answer", that scrolls to the card. It floats over the thread's last lines right above the composer, the way the composer's own panels do
 * (`absolute bottom-full` in the composer's popover slot, which sits beside the surface in the flow: a pointer left in the flow would squeeze it).
 * Nothing is pinned; the card is in the thread where the call happened.
 */
import { Button } from '@librechat/client';
import { Clock } from 'lucide-react';
import type { Agents } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { cardSelector } from './model';

export default function ApprovalPointer({ card }: { card: Agents.ApprovalCard }) {
  const localize = useLocalize();
  const go = () => {
    const target = document.querySelector<HTMLElement>(cardSelector(card.id));
    if (target == null) {
      return;
    }
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
    target.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  };
  return (
    <div className="absolute bottom-full z-10 mb-1 flex w-full">
      <div className="border-border-light bg-surface-primary rounded-lg border">
        <Button
          type="button"
          variant="quiet"
          size="sm"
          onClick={go}
          data-testid="action-card-pointer"
        >
          <Clock aria-hidden="true" className="text-status-warning size-4 shrink-0" />
          {localize('com_ui_action_card_pointer')}
        </Button>
      </div>
    </div>
  );
}
