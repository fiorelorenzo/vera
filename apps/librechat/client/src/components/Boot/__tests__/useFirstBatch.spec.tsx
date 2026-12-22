import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { EModelEndpoint, PermissionBits, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TConversation, TEndpointsConfig } from 'librechat-data-provider';
import useFirstBatch from '../useFirstBatch';

const LIST = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW }];
const endpoints = { [EModelEndpoint.agents]: {} } as unknown as TEndpointsConfig;
const chat = {
  conversationId: 'new',
  endpoint: EModelEndpoint.agents,
  agent_id: 'agent_a',
} as TConversation;

const batchOf = (client: QueryClient) =>
  renderHook(() => useFirstBatch(client, endpoints, 'new', chat), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

describe('useFirstBatch', () => {
  it("can draw with the chat's own voice, and is not done until the list the composer reads is in", () => {
    const client = new QueryClient();
    const { result } = batchOf(client);
    expect(result.current).toMatchObject({ voicesReady: false, listIn: false });

    act(() => client.setQueryData([QueryKeys.agent, 'agent_a'], { id: 'agent_a' }));
    expect(result.current).toMatchObject({ voicesReady: true, listIn: false });

    act(() => client.setQueryData(LIST, { data: [] }));
    expect(result.current).toMatchObject({ voicesReady: true, listIn: true });
  });
});
