/**
 * TENANT-ONLY. What the composer shows while a composed card waits (the 2026-12-01 action card row): one line, "Vera waits for
 * your answer", that scrolls to the card. It takes its own line above the composer, so it never covers what else is there
 * (the line of the questions that wait). Nothing is pinned; the card is in the thread where the call happened.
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
    <div className="mb-1 flex w-full">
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
