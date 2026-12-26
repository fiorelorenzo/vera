/**
 * TENANT-ONLY. What sits above the composer of what waits for the person and belongs to no chat. The questions themselves are rows:
 * on the new chat screen in its list (`Chat/Initiative`), in a chat that has begun in the right panel, opened from the one line drawn
 * here. A password request has a clock and belongs to the browser the chat drives: with no browser panel to type it in, it stays a
 * card here, and a push opens the app with `?ask=<id>` on it (`store.askFocus`).
 */
import type { ReactNode } from 'react';
import { useRecoilState } from 'recoil';
import { useBrowserPanelEnabled } from '~/hooks/useBrowserLive';
import PlanLine from '~/components/Plans/PlanLine';
import WaitingLine from './WaitingLine';
import AskStack from './AskStack';
import store from '~/store';

export default function ChatQuestions({
  started = false,
  submitting = false,
}: {
  started?: boolean;
  /** Whether a turn of the chat is running: its plan is read again as each one ends. */
  submitting?: boolean;
}): ReactNode {
  const browserPanel = useBrowserPanelEnabled();
  const [focus, setFocus] = useRecoilState(store.askFocus);
  return (
    <>
      {!browserPanel && (
        <AskStack
          scope="passwords"
          focusId={focus}
          onFocused={() => setFocus(null)}
          className="mx-auto max-h-[45vh] w-full max-w-3xl shrink-0 overflow-y-auto px-3 xl:max-w-4xl"
        />
      )}
      {started && <PlanLine submitting={submitting} />}
      {started && <WaitingLine />}
    </>
  );
}
