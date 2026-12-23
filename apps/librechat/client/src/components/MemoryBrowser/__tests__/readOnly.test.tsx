import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import MemoryBrowserView from '../MemoryBrowserView';
import type { MemoryPage } from '../types';

/**
 * The page with its real hook, over every verb `librechat-data-provider`'s request client has:
 * only `get` may ever be called, and it never names a bank.
 */
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: jest.fn(),
    getResponse: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
    deleteWithOptions: jest.fn(),
    postMultiPart: jest.fn(),
  },
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return { useLocalize: () => (key: string) => en[key] ?? key };
});
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: undefined }) }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('@librechat/client', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />,
  Switch: ({ checked, onCheckedChange: _change, ...props }: any) => (
    <button type="button" role="switch" aria-checked={checked} {...props} />
  ),
  useMediaQuery: (query: string) => query.includes('min-width: 1024px'),
  Popover: ({ children }: any) => <>{children}</>,
  PopoverTrigger: ({ children }: any) => <>{children}</>,
  PopoverContent: ({ children }: any) => <div>{children}</div>,
  StatusBadge: ({ label, icon: _icon, tone: _tone, busy: _busy, ...props }: any) => (
    <span {...props}>{label}</span>
  ),
}));

const PAGE: MemoryPage = {
  bank: 'luca',
  items: [
    {
      id: 'm1',
      text: 'a memory',
      type: 'world',
      tags: [],
      invalidated: false,
      edited: false,
      redacted: false,
      at: null,
      removable: false,
      provenance: { kind: 'none' },
    },
  ],
  counts: { all: 1 },
  nextOffset: null,
  retaining: 0,
};

const mockRequest = request as unknown as Record<string, jest.Mock>;

describe('browsing the memory page only reads', () => {
  it('makes GET requests to its routes, none of them carrying a bank, and no write of any kind', async () => {
    mockRequest.get.mockImplementation((url: string) => {
      const at = String(url);
      if (at.includes('/questions?')) {
        return Promise.resolve({ open: [], openCount: 0, settled: [], settledCount: 0 });
      }
      if (at.endsWith('/pause')) {
        return Promise.resolve({ bank: 'luca', paused: false, at: null, by: null });
      }
      return Promise.resolve(at.includes('/tags?') ? { tags: [] } : PAGE);
    });
    /** The column asks for the map's layout, for the projects' colours: there is none here. */
    mockRequest.getResponse.mockRejectedValue({ response: { status: 404 } });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RecoilRoot>
          <MemoryRouter initialEntries={['/memory?view=list']}>
            <MemoryBrowserView />
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );

    await screen.findByTestId('memory-card');
    fireEvent.change(screen.getByTestId('memory-filter-type'), { target: { value: 'world' } });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'memory' } });
    await waitFor(() =>
      expect(mockRequest.get.mock.calls.some(([url]) => String(url).includes('q=memory'))).toBe(
        true,
      ),
    );

    const urls = mockRequest.get.mock.calls.map(([url]) => String(url));
    expect(urls.length).toBeGreaterThanOrEqual(3);
    for (const url of urls.filter((one) => one.startsWith('/api/memory-browser/tags?'))) {
      expect(Object.fromEntries(new URL(url, 'http://x').searchParams)).toEqual({
        archive: 'mine',
      });
    }
    for (const url of urls) {
      expect(url).not.toMatch(/bank/i);
    }
    expect(urls.some((one) => one.startsWith('/api/memory-browser/questions?archive=mine'))).toBe(
      true,
    );
    expect(urls).toContain('/api/memory-browser/pause');
    expect(mockRequest.getResponse.mock.calls.map(([url]) => String(url))).toEqual([
      '/api/memory-browser/map/layout',
    ]);
    const listing = (one: string) =>
      one.startsWith('/api/memory-browser/items?') ||
      one.startsWith('/api/memory-browser/tags?') ||
      one.startsWith('/api/memory-browser/questions?') ||
      one === '/api/memory-browser/pause';
    expect(urls.every(listing)).toBe(true);
    for (const url of urls.filter((one) => one.startsWith('/api/memory-browser/items?'))) {
      expect(url.startsWith('/api/memory-browser/items?')).toBe(true);
      expect(url).not.toMatch(/bank/i);
      expect(Object.keys(Object.fromEntries(new URL(url, 'http://x').searchParams)).sort()).toEqual(
        expect.arrayContaining(['limit']),
      );
      for (const name of new URL(url, 'http://x').searchParams.keys()) {
        expect(['limit', 'type', 'q', 'offset', 'archive', 'tags', 'from', 'to']).toContain(name);
      }
    }
    for (const verb of [
      'post',
      'put',
      'patch',
      'delete',
      'deleteWithOptions',
      'postMultiPart',
    ] as const) {
      expect(mockRequest[verb]).not.toHaveBeenCalled();
    }
  });
});
