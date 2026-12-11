import { createElement } from 'react';
import { dataService } from 'librechat-data-provider';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useTagConversationMutation } from '../mutations';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, getConversationTags: jest.fn() },
  };
});

jest.mock('~/hooks', () => ({
  useUpdateTagsInConvo: () => ({ updateTagsInConversation: jest.fn() }),
}));

const getConversationTags = dataService.getConversationTags as jest.MockedFunction<
  typeof dataService.getConversationTags
>;

describe('useTagConversationMutation', () => {
  it('does not read the tags just by being mounted: a person without the bookmark permission would be answered 403', () => {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    renderHook(() => useTagConversationMutation('convo-1'), { wrapper });
    expect(getConversationTags).not.toHaveBeenCalled();
  });
});
