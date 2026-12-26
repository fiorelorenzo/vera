import { StepEvents } from 'librechat-data-provider';
import { createToolProgress, TOOL_PROGRESS_CHARS } from '../progress';

it('forwards the code reader progress to the call that made it, and asks no other server for any', () => {
  const sent: unknown[] = [];
  const emit = (payload: unknown) => void sent.push(payload);
  expect(createToolProgress({ serverName: 'linear', toolCallId: 'call_0', emit })).toBeUndefined();
  expect(createToolProgress({ serverName: 'code-reader', emit })).toBeUndefined();
  const onProgress = createToolProgress({
    serverName: 'code-reader',
    toolCallId: 'call_0',
    runId: 'r1',
    emit,
  });
  onProgress?.({ message: '{"phase":"reading"}' });
  onProgress?.({});
  onProgress?.({ message: 'x'.repeat(TOOL_PROGRESS_CHARS + 1) });
  expect(sent).toEqual([
    {
      event: StepEvents.ON_TOOL_PROGRESS,
      data: { tool_call_id: 'call_0', message: '{"phase":"reading"}', runId: 'r1' },
    },
  ]);
});
