/**
 * TENANT-ONLY. The rows of the new chat screen: what waits for the signed-in person and what was done for them. Each source maps
 * what it has to `InitiativeRow`; the list that draws them knows none of them. Today: the questions of Vera Code, the matters of
 * Vera's rounds and the cards Vera Code filed (docs/head/new-chat.md, "Rows of what waits").
 */
import type { InitiativeRow } from '~/components/Chat/Initiative/types';
import { useQuestionRows } from '~/components/Chat/Asks/questionRows';
import { useFiledRow } from '~/components/Chat/Code/filedRow';
import { useMatterRows } from '~/components/Chat/Initiative/matterRows';
import { useTenantAsks } from '~/hooks/useTenantAsks';

export function useInitiativeRows(): InitiativeRow[] {
  const { asks, answerGate } = useTenantAsks();
  const questions = useQuestionRows(asks, answerGate);
  const filed = useFiledRow();
  const matters = useMatterRows();
  /** The questions that stop a job first, then what Vera found, in its own order. */
  return [...questions, ...matters, ...(filed == null ? [] : [filed])];
}
