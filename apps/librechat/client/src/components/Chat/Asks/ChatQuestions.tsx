/**
 * TENANT-ONLY. What waits for the person and belongs to no browser profile (a run's question, a drafted card, a plan), with the cards filed for
 * them, above the composer of whatever chat is open. A push opens the app with `?ask=<id>`, which brings that question into view.
 */
import type { ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import FiledCards from '../Code/FiledCards';
import AskStack from './AskStack';

export default function ChatQuestions(): ReactNode {
  const params = new URLSearchParams(useLocation().search);
  return (
    <div
      className="mx-auto flex max-h-[45vh] w-full max-w-3xl shrink-0 flex-col overflow-y-auto px-3 empty:hidden xl:max-w-4xl"
      data-testid="chat-questions"
    >
      <AskStack scope="unscoped" focusId={params.get('browser') ? null : params.get('ask')} />
      <FiledCards />
    </div>
  );
}
