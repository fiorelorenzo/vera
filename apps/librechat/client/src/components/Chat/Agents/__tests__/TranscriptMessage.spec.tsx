import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { TranscriptRow } from '../TranscriptRows';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));
jest.mock('@librechat/client', () => ({ useToastContext: () => ({ showToast: jest.fn() }) }));
// The code block pulls in the artifact/roles stack; the Markdown pipeline under test is the real one.
jest.mock('~/components/Messages/Content/CodeBlock', () => ({
  __esModule: true,
  default: ({ codeChildren }: { codeChildren: React.ReactNode }) => <code>{codeChildren}</code>,
}));
jest.mock('~/hooks/Roles/useHasAccess', () => ({ __esModule: true, default: () => false }));
jest.mock('~/data-provider', () => ({
  useFileDownload: () => ({ refetch: jest.fn() }),
}));

const text = [
  '# Report',
  '',
  '- first',
  '- second',
  '',
  '```js',
  'const x = 1;',
  '```',
  '',
  '[docs](https://example.com/docs)',
  '',
  '<script>window.__pwned = 1</script>',
  '<img src=x onerror="window.__pwned = 2">',
].join('\n');

it('renders agent Markdown and never turns raw HTML into elements', () => {
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot>
        <TranscriptRow item={{ kind: 'message', id: 'm1', text } as never} />
      </RecoilRoot>
    </QueryClientProvider>,
  );
  const root = screen.getByTestId('transcript-message');
  expect(root.querySelector('h1')?.textContent).toBe('Report');
  expect(root.querySelectorAll('li')).toHaveLength(2);
  expect(root.querySelector('pre code')?.textContent).toContain('const x = 1;');
  const link = root.querySelector('a') as HTMLAnchorElement;
  expect(link.getAttribute('href')).toBe('https://example.com/docs');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  expect(container.querySelector('script')).toBeNull();
  expect(container.querySelector('img')).toBeNull();
  expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
});
