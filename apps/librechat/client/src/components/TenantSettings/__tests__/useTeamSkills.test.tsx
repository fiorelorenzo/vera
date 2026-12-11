import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useRemoveTeamSkill, useSaveTeamSkill, useUndoTeamSkill } from '../useTeamSkills';

const mockRequest = { get: jest.fn(), put: jest.fn(), post: jest.fn(), delete: jest.fn() };
jest.mock('librechat-data-provider', () => ({
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockRequest.get(...args),
    put: (...args: unknown[]) => mockRequest.put(...args),
    post: (...args: unknown[]) => mockRequest.post(...args),
    delete: (...args: unknown[]) => mockRequest.delete(...args),
  },
}));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

beforeEach(() => {
  for (const fn of Object.values(mockRequest)) {
    fn.mockReset();
    fn.mockResolvedValue({ ok: true, action: 'update', name: 'weekly-report', commit: 'abc' });
  }
});

describe('the team skills calls', () => {
  it('saves to the skill path with description, body and why, the name only in the path', async () => {
    const { result } = renderHook(() => useSaveTeamSkill(), { wrapper });
    await act(async () => {
      result.current.mutate({
        name: 'weekly-report',
        description: 'Use when the team asks for the report',
        body: '# Steps\n1. Gather',
        why: 'new quarter',
      });
    });
    await waitFor(() => expect(mockRequest.put).toHaveBeenCalledTimes(1));
    expect(mockRequest.put).toHaveBeenCalledWith('/api/tenant/team-skills/weekly-report', {
      description: 'Use when the team asks for the report',
      body: '# Steps\n1. Gather',
      why: 'new quarter',
    });
  });

  it('leaves why out when there is none', async () => {
    const { result } = renderHook(() => useSaveTeamSkill(), { wrapper });
    await act(async () => {
      result.current.mutate({ name: 'weekly-report', description: 'd', body: 'b' });
    });
    await waitFor(() => expect(mockRequest.put).toHaveBeenCalledTimes(1));
    expect(mockRequest.put.mock.calls[0][1]).toEqual({ description: 'd', body: 'b' });
  });

  it('removes by the skill path and undoes by commit', async () => {
    const remove = renderHook(() => useRemoveTeamSkill(), { wrapper });
    await act(async () => {
      remove.result.current.mutate('weekly-report');
    });
    await waitFor(() =>
      expect(mockRequest.delete).toHaveBeenCalledWith('/api/tenant/team-skills/weekly-report'),
    );

    const undo = renderHook(() => useUndoTeamSkill(), { wrapper });
    await act(async () => {
      undo.result.current.mutate('abc123');
    });
    await waitFor(() =>
      expect(mockRequest.post).toHaveBeenCalledWith('/api/tenant/team-skills/undo', {
        commit: 'abc123',
      }),
    );
  });
});
