import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ProjectPageEntry } from '~/data-provider';
import { groupPages, pageTitle } from '../tree';
import PagesPanel from '../PagesPanel';
import useWho from '../useWho';

const mockSave = jest.fn();
const mockUndo = jest.fn();
const entry = (path: string): ProjectPageEntry => ({
  path,
  version: `v-${path}`,
  size: 10,
  updatedAt: '2026-03-02T10:00:00Z',
  author: 'acme for ada@example.com',
  actor: 'voice',
  voice: 'acme',
  chat: null,
  commit: 'c1',
  op: 'write',
});
const mockPages = [
  'notes/2026-01-05-kickoff.md',
  'status.md',
  'documents/contract.pdf',
  'brief.md',
  'notes/2026-02-10-demo.md',
  'drafts/offer.md',
  'journal.md',
].map(entry);

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ user: { email: 'ada@example.com' } }),
}));
jest.mock('~/hooks/useLang', () => ({ __esModule: true, default: () => 'en' }));
jest.mock('~/components/Chat/Messages/Content/MarkdownLite', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: {} }),
  useProjectPagesQuery: () => ({ data: { pages: mockPages }, isLoading: false, isError: false }),
  useProjectPageQuery: (_id: string, path: string) => ({
    data: { ...mockPages.find((page) => page.path === path), text: `text of ${path}` },
    isLoading: false,
    isError: false,
  }),
  useProjectPageHistoryQuery: () => ({ data: undefined }),
  useSaveProjectPage: () => ({ mutate: mockSave, isLoading: false }),
  useUndoProjectChange: () => ({ mutate: mockUndo, isLoading: false }),
  downloadProjectDocument: jest.fn(),
}));

describe('who wrote a page', () => {
  it('names an agent of a person’s own that is not the reader’s without showing its id', () => {
    const { result } = renderHook(() => useWho());
    const own = `own-${'a'.repeat(24)}`;
    expect(result.current.voiceName(own)).toBe('com_ui_personal_agent');
    expect(result.current.voiceName('acme')).toBe('acme');
  });
});

describe('a project’s pages', () => {
  it('lists the frame’s pages first, notes newest first, then drafts and documents', () => {
    const tree = groupPages(mockPages).map((group) => [
      group.label,
      group.entries.map((page) => pageTitle(page.path, (key) => key)),
    ]);
    expect(tree).toEqual([
      [
        'com_ui_project_pages',
        ['com_ui_project_page_brief', 'com_ui_project_page_status', 'journal'],
      ],
      ['com_ui_project_notes', ['10/02 · demo', '05/01 · kickoff']],
      ['com_ui_project_drafts', ['offer']],
      ['com_ui_project_documents', ['contract.pdf']],
    ]);
  });

  it('on a phone puts the page where the tree was, and keeps an unsaved edit across it', () => {
    render(
      <MemoryRouter>
        <PagesPanel projectId="p2" stacked />
      </MemoryRouter>,
    );
    expect(screen.queryByText('text of status.md')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_project_page_status' }));
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_edit' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Half written.' } });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_project_pages' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_project_page_status' }));
    expect(screen.getByRole('textbox')).toHaveValue('Half written.');
  });

  it('opens the status page and saves an edit on the version it was opened at', () => {
    render(
      <MemoryRouter>
        <PagesPanel projectId="p1" />
      </MemoryRouter>,
    );
    expect(screen.getByText('text of status.md')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_edit' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Testing.' } });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
    expect(mockSave.mock.calls[0][0]).toEqual({
      path: 'status.md',
      content: 'Testing.',
      base: 'v-status.md',
    });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_project_undo' }));
    expect(mockUndo.mock.calls[0][0]).toBe('c1');
  });
});
