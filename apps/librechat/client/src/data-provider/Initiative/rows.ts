/**
 * TENANT-ONLY. The rows of the new chat screen: what waits for the signed-in person and what was done for them. Each source maps
 * what it has to `InitiativeRow`; the list that draws them knows none of them. Today: every question that belongs to no chat and
 * the cards Vera Code filed (docs/head/new-chat.md, "Rows of what waits").
 */
import type { InitiativeRow } from '~/components/Chat/Initiative/types';
import { useQuestionRows } from '~/components/Chat/Asks/questionRows';
import { useFiledRow } from '~/components/Chat/Code/filedRow';
import { useTenantAsks } from '~/hooks/useTenantAsks';

export function useInitiativeRows(focusId: string | null): InitiativeRow[] {
  const { asks, answerGate } = useTenantAsks();
  const questions = useQuestionRows(asks, answerGate, focusId);
  const filed = useFiledRow();
  return filed == null ? questions : [...questions, filed];
}
