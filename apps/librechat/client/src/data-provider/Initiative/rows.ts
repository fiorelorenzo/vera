/**
 * TENANT-ONLY. The rows of the new chat screen: what waits for the signed-in person and what was done for them. Each source maps
 * what it has to `InitiativeRow`; the list that draws them knows none of them. Today: every question that belongs to no chat, the
 * matters of Vera's rounds and the cards Vera Code filed (docs/develop/head/new-chat.md, "Rows of what waits").
 */
import type { InitiativeRow } from '~/components/Chat/Initiative/types';
import { useQuestionRows } from '~/components/Chat/Asks/questionRows';
import { useFiledRow } from '~/components/Chat/Code/filedRow';
import { useMatterRows } from '~/components/Chat/Initiative/matterRows';
import { useTenantAsks } from '~/hooks/useTenantAsks';

export function useInitiativeRows(focusId: string | null): InitiativeRow[] {
  const { asks, answerGate, answered } = useTenantAsks();
  const questions = useQuestionRows(asks, answerGate, focusId);
  const filed = useFiledRow();
  const matters = useMatterRows();
  /** The questions that stop a job first, then what Vera found, in its own order. The list keeps the place a row first had, so
   *  the matters come once the questions are known. */
  return [...questions, ...(answered ? matters : []), ...(filed == null ? [] : [filed])];
}
