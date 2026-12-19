import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  downloadFile,
  errorCode,
  FILES_QUERY_KEY,
  useFolder,
  useMoveEntry,
} from '../useWorkspaceFiles';

const mockGet = jest.fn();
const mockGetResponse = jest.fn();
const mockPost = jest.fn();
jest.mock('librechat-data-provider', () => ({
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    getResponse: (...args: unknown[]) => mockGetResponse(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}

describe('the Files page’s requests', () => {
  beforeEach(() => jest.clearAllMocks());

  it('asks for a folder by a path that survives a space, a slash and an accent, and names no one', async () => {
    mockGet.mockResolvedValue({ path: '', entries: [], truncated: false });
    const { wrapper } = setup();

    renderHook(() => useFolder('chat/Fatture è 2026'), { wrapper });

    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(mockGet).toHaveBeenCalledWith('/api/workspace/list?path=chat%2FFatture%20%C3%A8%202026');
  });

  it('does not ask while it is told not to', () => {
    const { wrapper } = setup();
    renderHook(() => useFolder('chat', false), { wrapper });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('posts only the two paths of a move, then reads every list, the trash and the previews again', async () => {
    mockPost.mockResolvedValue({ from: 'chat/a.txt', to: 'research/a.txt' });
    const { client, wrapper } = setup();
    const listing = renderHook(() => useFolder('chat'), { wrapper });
    mockGet.mockResolvedValue({ path: 'chat', entries: [], truncated: false });
    await waitFor(() => expect(listing.result.current.isSuccess).toBe(true));
    const before = mockGet.mock.calls.length;
    const spy = jest.spyOn(client, 'invalidateQueries');
    const move = renderHook(() => useMoveEntry(), { wrapper });

    await act(async () => {
      await move.result.current.mutateAsync({ from: 'chat/a.txt', to: 'research/a.txt' });
    });

    expect(mockPost).toHaveBeenCalledWith('/api/workspace/move', {
      from: 'chat/a.txt',
      to: 'research/a.txt',
    });
    expect(spy).toHaveBeenCalledWith(FILES_QUERY_KEY);
    await waitFor(() => expect(mockGet.mock.calls.length).toBeGreaterThan(before));
  });

  it('reads the code a route answered, and nothing from a failure that came with none', () => {
    expect(errorCode({ response: { status: 400, data: { code: 'WORKSPACE_TAKEN' } } })).toBe(
      'WORKSPACE_TAKEN',
    );
    expect(errorCode(new Error('Network Error'))).toBeUndefined();
    expect(errorCode(null)).toBeUndefined();
    expect(errorCode({ response: 'nope' })).toBeUndefined();
  });

  it('saves a download under the file’s own name, from the bytes the session was served', async () => {
    mockGetResponse.mockResolvedValue({ data: new Uint8Array([1, 2, 3]).buffer });
    URL.createObjectURL = jest.fn(() => 'blob:download');
    URL.revokeObjectURL = jest.fn();
    const clicked: Array<{ download: string; href: string }> = [];
    const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ download: this.download, href: this.href });
    });

    await downloadFile('chat/reports/Fattura Wix.pdf');

    expect(mockGetResponse).toHaveBeenCalledWith(
      '/api/workspace/file?path=chat%2Freports%2FFattura%20Wix.pdf',
      { responseType: 'arraybuffer' },
    );
    expect(clicked).toEqual([{ download: 'Fattura Wix.pdf', href: 'blob:download' }]);
    click.mockRestore();
  });
});
