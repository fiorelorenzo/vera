/**
 * TENANT-ONLY. Who reads what while a `repo_research` runs, under the call's row: one line for each reader and what it did last. Gone
 * when the call ends, which leaves its report (`ToolResultCards`).
 */
import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useMessageContext } from '~/Providers';
import { ptcTraceKey } from '~/hooks/SSE/ptc';
import { toolProgressByToolCallId } from '~/hooks/SSE/toolProgress';
import { codeCallSentence, researchProgress } from '~/utils/codeCalls';
import type { ResearchReader } from '~/utils/codeCalls';
import { useLocalize } from '~/hooks';

export default function ResearchProgress({ toolCallId }: { toolCallId?: string }) {
  const localize = useLocalize();
  const { messageId } = useMessageContext();
  const message = useAtomValue(
    toolProgressByToolCallId(
      toolCallId && messageId ? ptcTraceKey(messageId, toolCallId) : 'no-call',
    ),
  );
  const state = useMemo(() => researchProgress(message), [message]);
  if (state === null) {
    return null;
  }

  const doing = (reader: ResearchReader) => {
    if (reader.state === 'done') {
      return localize('com_ui_research_done', { 0: reader.points });
    }
    if (reader.state === 'stopped') {
      return localize('com_ui_research_stopped', { 0: reader.points });
    }
    const step = reader.step;
    const said =
      step &&
      codeCallSentence(step.tool, 'code-reader', step.args, (key, values) => localize(key, values));
    return said ?? localize('com_ui_research_thinking');
  };

  return (
    <div
      data-testid="research-progress"
      className="border-border-light text-text-secondary mt-1 mb-2 ml-2 flex flex-col gap-2 border-l-2 pl-3 text-xs leading-5"
    >
      {state.phase === 'splitting' && <p>{localize('com_ui_research_splitting')}</p>}
      {state.readers.length > 0 && (
        <ul className="flex flex-col gap-2">
          {state.readers.map((reader) => (
            <li key={reader.n} className="min-w-0 [overflow-wrap:anywhere]">
              <p className="text-text-primary font-medium">
                {localize('com_ui_research_reader', { 0: reader.n, 1: reader.topic })}
                {reader.repository !== undefined && (
                  <span className="text-text-secondary font-normal"> · {reader.repository}</span>
                )}
              </p>
              <p>{doing(reader)}</p>
            </li>
          ))}
        </ul>
      )}
      {state.phase === 'checking' && <p>{localize('com_ui_research_checking')}</p>}
    </div>
  );
}
