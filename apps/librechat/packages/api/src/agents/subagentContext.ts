/**
 * TENANT-ONLY. What the head adds to a subagent's run: the files granted to it, when the run shares files, and on its result the
 * answers the person gave in cards.
 */
import type { SubagentContextAdapter } from '@librechat/agents';
import type { RunFileSession } from '~/agents/files/session';
import { withCardAnswers } from '~/agents/hitl/answeredInCard';

export function createSubagentContext(runFiles?: RunFileSession): SubagentContextAdapter {
  return {
    prepare: async (input) => (runFiles == null ? {} : runFiles.prepare(input)),
    complete: async (input, result) => {
      const own = runFiles == null ? result : await runFiles.complete(input, result);
      return { content: withCardAnswers(own.content, result.messages) };
    },
  };
}
