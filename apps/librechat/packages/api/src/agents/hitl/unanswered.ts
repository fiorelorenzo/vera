/**
 * TENANT-ONLY (LOR-1704). A call of a tool whose connector does not answer (`api/server/services/unansweredMcp.js`) is denied with that
 * tool's sentence, so no rule pauses the run for an approval of a call that can do nothing, and whose arguments nobody saw a schema for.
 */
import type { ResolvedToolApprovalHook } from './hooks';

export function createUnansweredCallHook(
  unanswered: ReadonlyMap<string, string>,
): ResolvedToolApprovalHook {
  return {
    hook: async ({ toolName }) => {
      const reason = unanswered.get(toolName);
      return reason == null ? {} : { decision: 'deny', reason };
    },
  };
}
