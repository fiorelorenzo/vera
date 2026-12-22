/**
 * TENANT-ONLY. What waits for the person and belongs to no browser profile (a run's question, a drafted card, a plan), with the cards filed for
 * them, above the composer of whatever chat is open. A push opens the app with `?ask=<id>`, which brings that question into view.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import FiledCards from '../Code/FiledCards';
import { useLocalize } from '~/hooks';
import AskStack from './AskStack';

/** Whether the stack holds more below what is seen: it is capped, and a phone cuts a card with nothing else to say so. */
function useMoreBelow() {
  const ref = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const measure = useCallback(() => {
    const box = ref.current;
    setMore(box != null && box.scrollHeight - box.scrollTop - box.clientHeight > 8);
  }, []);
  useEffect(() => {
    const box = ref.current;
    if (box == null) {
      return undefined;
    }
    measure();
    // The cards arrive and grow after the stack is drawn.
    const changes = new MutationObserver(measure);
    changes.observe(box, { childList: true, subtree: true, characterData: true });
    window.addEventListener('resize', measure);
    return () => {
      changes.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [measure]);
  return { ref, more, measure };
}

export default function ChatQuestions(): ReactNode {
  const localize = useLocalize();
  const { ref, more, measure } = useMoreBelow();
  const params = new URLSearchParams(useLocation().search);
  return (
    <div
      ref={ref}
      onScroll={measure}
      className="mx-auto flex max-h-[45vh] w-full max-w-3xl shrink-0 flex-col overflow-y-auto px-3 empty:hidden xl:max-w-4xl"
      data-testid="chat-questions"
    >
      <AskStack scope="unscoped" focusId={params.get('browser') ? null : params.get('ask')} />
      <FiledCards />
      {more ? (
        <p
          aria-hidden="true"
          className="from-presentation text-text-secondary pointer-events-none sticky bottom-0 -mt-8 bg-gradient-to-t from-60% to-transparent pt-4 pb-1 text-center text-xs"
          data-testid="chat-questions-more"
        >
          {localize('com_ui_code_more_below')}
        </p>
      ) : null}
    </div>
  );
}
