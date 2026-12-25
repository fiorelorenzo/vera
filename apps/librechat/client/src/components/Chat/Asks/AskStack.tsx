/**
 * TENANT-ONLY. The password requests of one surface, as cards that grow in, say what happened, and fold away.
 *
 *   <AskStack scope={{ profile: 'personal' }} focusId={intent.browser?.ask} />   the browser panel / a profile's card
 *   <AskStack scope="passwords" />                                              every profile's
 *
 * It reads and answers through `useTenantAsks`, renders nothing while there is nothing to ask, and announces a new
 * request politely (a live region). `focusId` is the `ask` of a deep link: that card is scrolled into view and its
 * field takes the keyboard.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocalize } from '~/hooks';
import { useTenantAsks } from '~/hooks/useTenantAsks';
import { cn } from '~/utils';
import { Reveal } from '../Reveal';
import SecretAsk from './SecretAsk';
import { asksInScope } from './askModel';
import type { AskScope } from './askModel';

export interface AskStackProps {
  scope: AskScope;
  /** The `ask` of a deep link: this card is brought into view and focused once. */
  focusId?: string | null;
  /** The card of `focusId` was brought into view. */
  onFocused?: () => void;
  className?: string;
}

export default function AskStack({ scope, focusId = null, onFocused, className }: AskStackProps) {
  const localize = useLocalize();
  const { asks, submitSecret, cancelSecret } = useTenantAsks();
  const root = useRef<HTMLDivElement>(null);
  /** Cards folding away, then cards gone for good (until the service reports the question afresh, which it does not). */
  const [closing, setClosing] = useState<readonly string[]>([]);
  const [gone, setGone] = useState<readonly string[]>([]);
  const focused = useRef<string | null>(null);

  const visible = asksInScope(asks, scope).filter((ask) => !gone.includes(ask.id));
  const target = focusId != null && visible.some((ask) => ask.id === focusId) ? focusId : null;

  useEffect(() => {
    if (target == null || focused.current === target) {
      return;
    }
    focused.current = target;
    const card = root.current?.querySelector(`[data-ask-id="${target}"]`);
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    card?.scrollIntoView?.({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' });
    onFocused?.();
    // Only a new target moves the stack: `onFocused` is a new function at each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  const dismiss = useCallback((id: string) => setClosing((current) => [...current, id]), []);
  const forget = useCallback((id: string) => setGone((current) => [...current, id]), []);

  if (visible.length === 0) {
    return null;
  }
  return (
    <div
      ref={root}
      role="region"
      aria-label={localize('com_ui_ask_region')}
      aria-live="polite"
      className={cn('flex flex-col', className)}
      data-testid="ask-stack"
    >
      {visible.map((ask) => (
        <Reveal
          key={ask.id}
          animate
          open={!closing.includes(ask.id)}
          onClosed={() => forget(ask.id)}
          testId="ask-reveal"
        >
          <SecretAsk
            ask={ask}
            onSubmit={submitSecret}
            onCancel={cancelSecret}
            onDone={dismiss}
            takeFocus={target === ask.id}
          />
        </Reveal>
      ))}
    </div>
  );
}
