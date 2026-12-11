/**
 * TENANT-ONLY. The stored `present_card` tool call of a message, drawn on the action card (LOR-995): the record a reload reads. The
 * live pause owns the card while the run waits on it (`Part.tsx`'s claim), so a call still waiting draws nothing here; once the
 * person answered it folds to the card and the button they chose, and a card nobody answered before the turn ended reads expired.
 * A card that does not wait is drawn only after the tool confirmed it showed it.
 */
import type { ReactNode } from 'react';
import PresentedCardView from './PresentedCard';
import { presentedFromArgs, wasShown } from './presented';

export default function PresentedToolCall({
  args,
  output,
  toolCallId,
  isSubmitting,
  failed,
}: {
  args: unknown;
  output: string;
  toolCallId?: string;
  isSubmitting: boolean;
  failed: boolean;
}): ReactNode {
  const card = presentedFromArgs(args);
  if (card == null || failed) {
    return null;
  }
  if (!card.wait) {
    return wasShown(output) ? (
      <PresentedCardView card={card} toolCallId={toolCallId} output={output} />
    ) : null;
  }
  if (output === '' && isSubmitting) {
    return null;
  }
  return <PresentedCardView card={card} toolCallId={toolCallId} output={output} settled />;
}
