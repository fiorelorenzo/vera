/**
 * TENANT-ONLY. What waits for the person and belongs to no browser profile (a run's question, a drafted card, a plan) above the composer.
 * In a chat that has begun it is one line that opens them in the right panel. On the new chat screen the questions that say what
 * they are about are rows of its list (`Chat/Initiative`); the others are drawn here. A push opens the app with `?ask=<id>`, which brings that question into view (`store.askFocus`).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useRecoilState } from 'recoil';
import { useBrowserPanelEnabled } from '~/hooks/useBrowserLive';
import type { TenantAsk } from '~/hooks/useTenantAsks';
import { useLocalize } from '~/hooks';
import { hasAbout } from './questionRows';
import WaitingLine from './WaitingLine';
import AskStack from './AskStack';
import store from '~/store';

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

/** A password request has a clock and belongs to the browser the chat drives: with no browser panel to show it in, it stays a card. */
function StartedChat(): ReactNode {
  const browserPanel = useBrowserPanelEnabled();
  return (
    <>
      {!browserPanel && (
        <AskStack
          scope="passwords"
          className="mx-auto max-h-[45vh] w-full max-w-3xl shrink-0 overflow-y-auto px-3 xl:max-w-4xl"
        />
      )}
      <WaitingLine />
    </>
  );
}

const isCard = (ask: TenantAsk) => !hasAbout(ask);

function NewChat(): ReactNode {
  const localize = useLocalize();
  const { ref, more, measure } = useMoreBelow();
  const [focus, setFocus] = useRecoilState(store.askFocus);
  return (
    <div
      ref={ref}
      onScroll={measure}
      className="mx-auto flex max-h-[45vh] w-full max-w-3xl shrink-0 flex-col overflow-y-auto px-3 empty:hidden xl:max-w-4xl"
      data-testid="chat-questions"
    >
      <AskStack scope="unscoped" filter={isCard} focusId={focus} onFocused={() => setFocus(null)} />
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

export default function ChatQuestions({ started = false }: { started?: boolean }): ReactNode {
  return started ? <StartedChat /> : <NewChat />;
}
