import { readApprovalDecline } from 'librechat-data-provider';
import type { useLocalize } from '~/hooks';

/**
 * What the person reads in place of a stored result that is their own no (`approvalDecline.ts` in the data provider): the
 * line in their language, with what they typed in the card. The stored text is what the model was told, in English, so it
 * is never shown as it is. `null` for any other result.
 */
export function declinedWording(
  output: string,
  localize: ReturnType<typeof useLocalize>,
): string | null {
  const declined = readApprovalDecline(output);
  if (declined == null) {
    return null;
  }
  return declined.note == null
    ? localize('com_ui_approval_declined')
    : localize('com_ui_approval_declined_note', { 0: declined.note });
}
