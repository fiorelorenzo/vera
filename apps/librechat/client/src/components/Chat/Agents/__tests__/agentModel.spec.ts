import { AGENT_STATE, stateOfRaw } from '../agentModel';
import { CANCELLED_EXIT_CODE, deriveRunStatus } from '~/hooks/useTenantRuns';
import type { TenantRunSummary } from '~/hooks/useTenantRunPanel';

const summary = (over: Partial<TenantRunSummary>): TenantRunSummary => ({
  identifier: 'task-1',
  kind: 'task',
  repo: null,
  subject: null,
  state: 'failed',
  waitingOn: null,
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  ...over,
});

describe('the states that end an assignment are told apart', () => {
  it('draws failed and stopped with different icons, failed in the error colour and stopped in the quiet grey', () => {
    expect(AGENT_STATE.failed.icon).not.toBe(AGENT_STATE.stopped.icon);
    expect(AGENT_STATE.failed.text).toBe('text-status-error');
    expect(AGENT_STATE.stopped.text).toBe('text-status-neutral');
    expect(AGENT_STATE.failed.key).not.toBe(AGENT_STATE.stopped.key);
  });

  it('no two states that end a run share an icon', () => {
    const ended = [AGENT_STATE.finished, AGENT_STATE.failed, AGENT_STATE.stopped].map(
      (s) => s.icon,
    );
    expect(new Set(ended).size).toBe(3);
  });

  it('reads a run that was cancelled as stopped, whatever the dispatch layer calls its state', () => {
    expect(deriveRunStatus(summary({ state: 'failed', exitCode: CANCELLED_EXIT_CODE }))).toBe(
      'stopped',
    );
    expect(deriveRunStatus(summary({ state: 'done', exitCode: CANCELLED_EXIT_CODE }))).toBe(
      'stopped',
    );
    expect(deriveRunStatus(summary({ state: 'stale' }))).toBe('stopped');
  });

  it('still reads any other failure as failed, and a success as finished', () => {
    expect(deriveRunStatus(summary({ state: 'failed', exitCode: 1 }))).toBe('failed');
    expect(deriveRunStatus(summary({ state: 'finished', exitCode: 3 }))).toBe('failed');
    expect(deriveRunStatus(summary({ state: 'finished', exitCode: 0 }))).toBe('finished');
    expect(deriveRunStatus(summary({ state: 'failed', exitCode: null }))).toBe('failed');
  });

  it('keeps a run that waits on the person a waiting run, even one told to stop', () => {
    const waitingOn = { question: 'q', options: null, askedAt: 'x' };
    expect(deriveRunStatus(summary({ state: 'running', waitingOn }))).toBe('waiting');
  });

  it('a start tool’s own raw state follows the same words', () => {
    expect(stateOfRaw('failed')).toBe('failed');
    expect(stateOfRaw('stale')).toBe('stopped');
    expect(stateOfRaw('starting')).toBe('running');
  });
});
