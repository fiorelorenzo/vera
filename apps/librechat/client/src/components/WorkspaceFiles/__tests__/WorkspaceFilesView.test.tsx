import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import WorkspaceFilesView, { NOTICE_MS } from '../WorkspaceFilesView';
import type { TrashItem, WorkspaceEntry } from '../types';
import store from '~/store';

/** The real strings of both locales, with named values filled in the way i18next does. */
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) => {
      const table = (globalThis as { __lang?: string }).__lang === 'it' ? it : en;
      const plural =
        values?.count === undefined
          ? undefined
          : table[`${key}_${values.count === 1 ? 'one' : 'other'}`];
      return (plural ?? table[key] ?? key).replace(
        /\{\{(\w+)\}\}/g,
        (_match: string, name: string) => String(values?.[name] ?? ''),
      );
    },
  };
});
let mockSpecs: Array<{ name: string; label: string }> = [];
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { modelSpecs: { list: mockSpecs } } }),
}));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('@librechat/client', () => ({
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  Button: require('react').forwardRef(
    (
      {
        children,
        loading,
        ...props
      }: React.ButtonHTMLAttributes<HTMLButtonElement> & { loading?: boolean },
      ref: React.Ref<HTMLButtonElement>,
    ) => (
      <button ref={ref} aria-busy={loading || undefined} {...props}>
        {children}
      </button>
    ),
  ),
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  useMediaQuery: (query: string) =>
    (globalThis as { __docked?: boolean }).__docked === true && query.includes('1024'),
}));
jest.mock('~/components/TenantSettings/RowMenu', () => ({
  RowMenu: ({
    items,
    testId,
    subject,
    tabIndex,
  }: {
    items: Array<{ id: string; label: string; onSelect: () => void }>;
    testId: string;
    subject: string;
    tabIndex?: number;
  }) => (
    <div data-testid={testId} data-subject={subject}>
      <button type="button" tabIndex={tabIndex} data-testid={`${testId}-trigger`} />
      {items.map((one) => (
        <button
          key={one.id}
          type="button"
          tabIndex={-1}
          data-testid={`${testId}-${one.id}`}
          onClick={one.onSelect}
        >
          {one.label}
        </button>
      ))}
    </div>
  ),
}));
jest.mock('~/components/TenantSettings/ui', () => ({
  StepDialog: ({
    title,
    stepTitle,
    children,
    footer,
  }: {
    title: string;
    stepTitle?: string;
    children: React.ReactNode;
    footer: React.ReactNode;
  }) => (
    <div role="dialog" aria-label={title}>
      <p>{stepTitle}</p>
      {children}
      {footer}
    </div>
  ),
}));

/** The second argument a page gives a mutation: what to run when the head answered. */
type Succeeds = { onSuccess: (result: unknown) => void };
type Result = {
  data?: unknown;
  isLoading?: boolean;
  isError?: boolean;
  error?: unknown;
  refetch?: jest.Mock;
};
let mockFolders: Record<string, Result> = {};
let mockTrash: Result = {};
let mockBytes: Result = {};
const mockFolderCalls: Array<[string, boolean]> = [];
const mockMove = jest.fn();
const mockDelete = jest.fn();
const mockUpload = jest.fn();
const mockRestore = jest.fn();
const mockDownload = jest.fn();
let mockMoveState: Record<string, unknown> = {};
let mockRestoreState: Record<string, unknown> = {};
jest.mock('../useWorkspaceFiles', () => ({
  errorCode: (error: { response?: { data?: { code?: string } } } | null) =>
    error?.response?.data?.code,
  downloadFile: (...args: unknown[]) => mockDownload(...args),
  useFolder: (path: string, enabled = true) => {
    mockFolderCalls.push([path, enabled]);
    return enabled
      ? (mockFolders[path] ?? { data: undefined, isLoading: true })
      : { data: undefined, isLoading: false };
  },
  useTrash: () => mockTrash,
  useFileBytes: () => mockBytes,
  useMoveEntry: () => ({
    mutate: mockMove,
    isLoading: false,
    isError: false,
    reset: jest.fn(),
    ...mockMoveState,
  }),
  useUploadFile: () => ({ mutate: mockUpload, isLoading: false }),
  useDeleteEntry: () => ({ mutate: mockDelete, isLoading: false }),
  useRestoreItem: () => ({
    mutate: mockRestore,
    isLoading: false,
    isError: false,
    error: null,
    variables: undefined,
    ...mockRestoreState,
  }),
}));

const file = (
  name: string,
  size: number,
  modifiedAt = '2026-12-18T09:30:00.000Z',
): WorkspaceEntry => ({
  name,
  type: 'file',
  size,
  modifiedAt,
});
const folder = (
  name: string,
  modifiedAt: string | null = '2026-12-17T08:00:00.000Z',
): WorkspaceEntry => ({
  name,
  type: 'folder',
  size: 0,
  modifiedAt,
});
const listing = (path: string, entries: WorkspaceEntry[]): Result => ({
  data: { path, entries, truncated: false },
  isLoading: false,
  isError: false,
  refetch: jest.fn(),
});
const bytesOf = (text: string): ArrayBuffer => {
  const encoded = new TextEncoder().encode(text);
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
};

const TRASH: TrashItem[] = [
  {
    id: '2026-12-18T10-00-00-000Z-aa11bb',
    voice: 'chat',
    path: 'reports/old.txt',
    deletedAt: '2026-12-18T10:00:00.000Z',
  },
  {
    id: '2026-12-17T10-00-00-000Z-cc22dd',
    voice: 'research',
    path: 'draft.md',
    deletedAt: '2026-12-17T10:00:00.000Z',
  },
];

function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <p data-testid="where">{`${location.pathname}${location.search}`}</p>
      <button type="button" data-testid="browser-back" onClick={() => navigate(-1)} />
    </>
  );
}

function renderView(entry = '/files', lang = 'en-US') {
  (globalThis as { __lang?: string }).__lang = lang.startsWith('it') ? 'it' : 'en';
  return render(
    <RecoilRoot initializeState={({ set }) => set(store.lang, lang)}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/files/*" element={<WorkspaceFilesView />} />
        </Routes>
        <Where />
      </MemoryRouter>
    </RecoilRoot>,
  );
}

const treeFile = (path: string) => screen.getByTestId(`files-tree-file-${path}`);
const treeFolder = (path: string) => screen.getByTestId(`files-tree-folder-${path}`);
const action = (path: string, id: string) => screen.getByTestId(`files-menu-${path}-${id}`);
const where = () => screen.getByTestId('where').textContent;

describe('WorkspaceFilesView', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFolderCalls.length = 0;
    mockMoveState = {};
    mockRestoreState = {};
    mockSpecs = [];
    mockDownload.mockResolvedValue(undefined);
    (globalThis as { __docked?: boolean }).__docked = true;
    mockFolders = {
      '': listing('', [folder('chat'), folder('research'), folder('ideas', null)]),
      chat: listing('chat', [
        file('notes.txt', 11),
        folder('reports'),
        file('photo.png', 2048),
        file('data.bin', 5),
        file('Fattura 10.pdf', 300000),
        file('Fattura 2.pdf', 300000),
      ]),
      'chat/reports': listing('chat/reports', []),
      research: listing('research', []),
    };
    mockTrash = { data: { items: TRASH }, isLoading: false, isError: false, refetch: jest.fn() };
    mockBytes = { data: bytesOf('hello from a voice'), isLoading: false, isError: false };
    URL.createObjectURL = jest.fn(() => 'blob:preview');
    URL.revokeObjectURL = jest.fn();
  });

  it('uploads into the folder chosen in the tree, and says why one was refused', () => {
    renderView('/files');
    expect(screen.queryByTestId('files-upload')).toBeNull();

    fireEvent.click(treeFolder('chat'));
    fireEvent.click(treeFolder('chat/reports'));

    expect(where()).toBe('/files/chat/reports');
    expect(screen.getByTestId('files-upload')).toHaveAccessibleName('Upload to the folder reports');
    const picked = new File(['x'], 'budget.xlsx');
    fireEvent.change(screen.getByTestId('files-upload-input'), { target: { files: [picked] } });
    expect(mockUpload).toHaveBeenCalledWith(
      { folder: 'chat/reports', file: picked },
      expect.anything(),
    );
    act(() =>
      mockUpload.mock.calls[0][1].onError({ response: { data: { code: 'WORKSPACE_TAKEN' } } }),
    );
    expect(screen.getByTestId('files-notice')).toHaveTextContent('budget.xlsx is already there');
  });

  it('opens and closes a folder by its row, and makes it the current one', () => {
    renderView('/files');

    fireEvent.click(treeFolder('chat'));
    expect(where()).toBe('/files/chat');
    expect(treeFolder('chat')).toHaveAttribute('aria-expanded', 'true');
    expect(treeFile('chat/notes.txt')).toBeTruthy();

    fireEvent.click(treeFolder('chat'));
    expect(treeFolder('chat')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('files-tree-file-chat/notes.txt')).toBeNull();
    expect(where()).toBe('/files/chat');
  });

  it('asks to pick a file while none is open, naming the current folder of a voice', () => {
    renderView('/files');
    expect(screen.getByTestId('files-pick')).toHaveTextContent('Pick a file in the tree');

    fireEvent.click(treeFolder('chat'));
    expect(screen.getByTestId('files-pick')).toHaveTextContent('Current folder: chat');
    expect(screen.getAllByRole('button', { name: /^Upload/ })).toHaveLength(1);
    expect(screen.queryByTestId('files-preview')).toBeNull();
  });

  it('gives every row below a voice’s own folder its actions, and a voice’s folder none', () => {
    renderView('/files/chat');

    expect(screen.queryByTestId('files-menu-chat-move')).toBeNull();
    expect(screen.queryByTestId('files-menu-chat-delete')).toBeNull();
    expect(action('chat/reports', 'move')).toBeTruthy();
    expect(screen.queryByTestId('files-menu-chat/reports-download')).toBeNull();
    fireEvent.click(action('chat/notes.txt', 'download'));
    expect(mockDownload).toHaveBeenCalledWith('chat/notes.txt');
  });

  it('opens a file from the tree into the preview and the address, and closes it', () => {
    renderView('/files/chat');

    fireEvent.click(treeFile('chat/notes.txt'));

    expect(where()).toBe('/files/chat?open=notes.txt');
    const panel = screen.getByTestId('files-preview');
    expect(within(panel).getByText('hello from a voice')).toBeTruthy();
    expect(within(panel).getByText('chat/notes.txt')).toBeTruthy();
    fireEvent.click(screen.getByTestId('files-preview-close'));
    expect(where()).toBe('/files/chat');
    expect(screen.queryByTestId('files-preview')).toBeNull();
  });

  it('keeps the file open while the person goes through other folders, and Back closes it', () => {
    renderView('/files/chat');
    fireEvent.click(treeFile('chat/notes.txt'));

    fireEvent.click(treeFolder('research'));

    expect(where()).toBe('/files/research?open=chat%2Fnotes.txt');
    expect(screen.getByTestId('files-preview')).toHaveTextContent('hello from a voice');
    expect(treeFile('chat/notes.txt')).toHaveAttribute('aria-current', 'true');
    expect(treeFolder('research')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('files-upload')).toHaveAccessibleName(
      'Upload to the folder research',
    );
    fireEvent.click(screen.getByTestId('browser-back'));
    expect(where()).toBe('/files/chat');
    expect(screen.queryByTestId('files-preview')).toBeNull();
  });

  it('opens a linked file of another folder, and closes it when it is moved to the trash', () => {
    mockDelete.mockImplementation((_input: unknown, options: Succeeds) =>
      options.onSuccess({ path: 'chat/notes.txt', trashId: '2026-12-19T10-00-00-000Z-ab12cd' }),
    );
    renderView('/files/research?open=chat%2Fnotes.txt');
    expect(screen.getByTestId('files-preview')).toHaveTextContent('hello from a voice');

    fireEvent.click(action('chat/notes.txt', 'delete'));

    expect(where()).toBe('/files/research');
    expect(screen.queryByTestId('files-preview')).toBeNull();
  });

  it('closes a preview on a phone with its back button or the browser’s, whichever file is open', () => {
    (globalThis as { __docked?: boolean }).__docked = false;
    renderView('/files/chat');

    fireEvent.click(treeFile('chat/notes.txt'));
    expect(screen.queryByTestId('files-preview-close')).toBeNull();
    fireEvent.click(screen.getByTestId('files-preview-back'));
    expect(where()).toBe('/files/chat');

    fireEvent.click(treeFile('chat/notes.txt'));
    fireEvent.click(screen.getByTestId('browser-back'));
    expect(where()).toBe('/files/chat');
    expect(screen.queryByTestId('files-preview')).toBeNull();
  });

  it('expands the folders of a linked file and draws a picture from the bytes the head served', () => {
    renderView('/files/chat?open=photo.png');

    expect(treeFile('chat/photo.png')).toHaveAttribute('aria-current', 'true');
    const image = within(screen.getByTestId('files-preview')).getByTestId('files-preview-image');
    expect(image.getAttribute('src')).toBe('blob:preview');
    expect(image.getAttribute('alt')).toBe('photo.png');
  });

  it('says a linked file that is not there is gone', () => {
    renderView('/files/chat?open=missing.txt');
    const panel = screen.getByTestId('files-preview');
    expect(panel).toHaveTextContent('That file is not there any more.');
    fireEvent.click(screen.getByTestId('files-preview-close'));
    expect(where()).toBe('/files/chat');
  });

  it('keeps the tab stop on the open file of the current folder, opened from another or linked', () => {
    renderView('/files');
    fireEvent.click(screen.getByTestId('files-tree-toggle-chat'));
    fireEvent.click(treeFile('chat/notes.txt'));
    expect(treeFile('chat/notes.txt')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('files-menu-chat/notes.txt-trigger')).toHaveAttribute(
      'tabindex',
      '0',
    );

    const { container } = renderView('/files/chat?open=photo.png');
    expect(within(container).getByTestId('files-tree-file-chat/photo.png')).toHaveAttribute(
      'tabindex',
      '0',
    );
  });

  it('closes on Escape from an open folder of the tree', () => {
    renderView('/files/chat?open=notes.txt');
    act(() => treeFolder('chat').focus());
    fireEvent.keyDown(treeFolder('chat'), { key: 'Escape' });
    expect(where()).toBe('/files/chat');
  });

  it('returns the focus to the file’s row when the preview is closed from inside', () => {
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation((run) => {
      queueMicrotask(() => run(0));
      return 0;
    });
    renderView('/files/chat?open=notes.txt');
    const close = screen.getByTestId('files-preview-close');
    act(() => close.focus());
    fireEvent.click(close);
    return Promise.resolve().then(() => expect(treeFile('chat/notes.txt')).toHaveFocus());
  });

  it('offers the download of a linked file past the cut of a long folder', () => {
    mockFolders.chat = {
      ...mockFolders.chat,
      data: { path: 'chat', entries: [file('notes.txt', 11)], truncated: true },
    };
    renderView('/files/chat?open=late.txt');
    expect(screen.getByTestId('files-preview')).toHaveTextContent('only its first 1000 items');
    fireEvent.click(screen.getByTestId('files-preview-download'));
    expect(mockDownload).toHaveBeenCalledWith('chat/late.txt');
  });

  it('draws a PDF in a frame, and gives a type with no preview a sentence and the download', () => {
    renderView('/files/chat?open=Fattura%202.pdf');
    expect(
      within(screen.getByTestId('files-preview')).getByTestId('files-preview-pdf'),
    ).toBeTruthy();

    renderView('/files/chat?open=data.bin');
    const panels = screen.getAllByTestId('files-preview');
    expect(within(panels[1]).getByText(/no preview/)).toBeTruthy();
    fireEvent.click(within(panels[1]).getByTestId('files-preview-download'));
    expect(mockDownload).toHaveBeenCalledWith('chat/data.bin');
  });

  it('does not draw a file past what a preview is read from, and says why a read failed', () => {
    mockFolders.chat = listing('chat', [file('big.txt', 5 * 1024 * 1024)]);
    renderView('/files/chat?open=big.txt');
    expect(
      within(screen.getByTestId('files-preview')).getByText(/too large to preview/),
    ).toBeTruthy();
  });

  it('says a folder closed to a running agent is busy for a moment', () => {
    mockFolders.chat = {
      isError: true,
      error: { response: { status: 409, data: { code: 'WORKSPACE_BUSY' } } },
      refetch: jest.fn(),
    };
    renderView('/files/chat');
    expect(screen.getByTestId('files-error').textContent).toContain(
      'An agent is running in this folder',
    );
    expect(screen.queryByTestId('files-empty')).toBeNull();
  });

  it('says a folder that is gone is gone, and the way back to the top', () => {
    mockFolders['chat/old'] = {
      isError: true,
      error: { response: { status: 404, data: { code: 'WORKSPACE_NOT_FOUND' } } },
    };
    renderView('/files/chat/old');
    const alert = screen.getByTestId('files-error');
    expect(alert.textContent).toContain('not there any more');
    fireEvent.click(within(alert).getByText('All folders'));
    expect(where()).toBe('/files');
  });

  it('says a deployment with no workspace has none to show', () => {
    mockFolders[''] = {
      isError: true,
      error: { response: { status: 404, data: { code: 'WORKSPACE_NOT_CONFIGURED' } } },
    };
    mockFolders.chat = mockFolders[''];
    renderView('/files/chat');
    expect(screen.getByTestId('files-error').textContent).toContain('no workspace to show');
    expect(within(screen.getByTestId('files-error')).queryByRole('button')).toBeNull();
    /** One sentence and nothing else: no tree, no trash, no preview to look at an empty workspace with. */
    expect(screen.queryByTestId('files-open-trash')).toBeNull();
    expect(screen.queryByTestId('files-tree')).toBeNull();
    expect(screen.queryByTestId('files-preview')).toBeNull();
  });

  it('lists a folder’s subfolders and then its files by name, numbers in order', () => {
    renderView('/files/chat');
    const names = within(screen.getByTestId('files-tree'))
      .getAllByTestId(/^files-tree-(folder|file)-chat\//)
      .map((one) => one.lastElementChild?.textContent);
    expect(names).toEqual([
      'reports',
      'data.bin',
      'Fattura 2.pdf',
      'Fattura 10.pdf',
      'notes.txt',
      'photo.png',
    ]);
  });

  it('keeps one tab stop, moved with the arrows, with the menu of that row the only one after it', () => {
    renderView('/files/chat');
    const tree = screen.getByTestId('files-tree');
    const stops = () =>
      Array.from(tree.querySelectorAll<HTMLElement>('button')).filter((one) => one.tabIndex === 0);
    expect(stops()).toEqual([treeFolder('chat')]);

    act(() => stops()[0].focus());
    fireEvent.keyDown(stops()[0], { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    const file = treeFile('chat/data.bin');
    expect(file).toHaveFocus();
    expect(stops()).toEqual([file, screen.getByTestId('files-menu-chat/data.bin-trigger')]);
    expect(file).toHaveAccessibleName('File data.bin');

    fireEvent.keyDown(file, { key: 'ArrowLeft' });
    expect(treeFolder('chat')).toHaveFocus();
  });

  it('moves the stop to the current folder once a deep link has read it, and leaves chords alone', () => {
    const chat = mockFolders.chat;
    delete mockFolders.chat;
    renderView('/files/chat/reports');
    expect(screen.getByTestId('files-tree-root')).toHaveAttribute('tabindex', '0');

    mockFolders.chat = chat;
    fireEvent.click(screen.getByTestId('files-tree-toggle-research'));
    const reports = treeFolder('chat/reports');
    expect(reports).toHaveAttribute('tabindex', '0');

    act(() => reports.focus());
    expect(fireEvent.keyDown(reports, { key: 'ArrowLeft', altKey: true })).toBe(true);
    expect(reports).toHaveFocus();
  });

  it('says a folder cut at the cap, and draws nothing under one now said empty', () => {
    mockFolders.chat = {
      ...mockFolders.chat,
      data: { path: 'chat', entries: [file('notes.txt', 11)], truncated: true },
    };
    renderView('/files/chat');
    const tree = within(screen.getByTestId('files-tree'));
    expect(tree.getByText(/first 1000 items/)).toBeInTheDocument();

    mockFolders[''] = listing('', [{ ...folder('chat'), empty: true }]);
    const { container } = renderView('/files/chat');
    expect(within(container).queryByTestId('files-tree-file-chat/notes.txt')).toBeNull();
    expect(within(container).queryByTestId('files-tree-toggle-chat')).toBeNull();
  });

  it('shows one loading indicator on the first load, and no empty state', () => {
    mockFolders = {};
    renderView('/files/chat/reports');
    expect(screen.getAllByTestId('loading')).toHaveLength(1);
    expect(screen.queryByTestId('files-empty')).toBeNull();
    expect(screen.queryByTestId('files-pick')).toBeNull();
  });

  it('retries a failed list from the tree', () => {
    const refetch = jest.fn();
    mockFolders.chat = { isError: true, error: new Error('down'), refetch };
    renderView('/files/chat');
    fireEvent.click(within(screen.getByTestId('files-error')).getByText('Try again'));
    expect(refetch).toHaveBeenCalled();
  });

  it('tells an empty folder from a voice with no folder yet', () => {
    renderView('/files/chat/reports');
    expect(screen.getByTestId('files-empty').textContent).toContain('This folder is empty');

    mockFolders[''] = listing('', []);
    renderView('/files');
    expect(screen.getAllByTestId('files-empty')[1].textContent).toContain('No folders yet');
  });

  it('moves a file to another voice’s folder, keeping its subfolder, and nothing is sent until the person confirms', () => {
    mockFolders['chat/reports'] = listing('chat/reports', [file('q3.txt', 40)]);
    renderView('/files/chat/reports');

    fireEvent.click(action('chat/reports/q3.txt', 'move'));
    const dialog = screen.getByRole('dialog', { name: 'Move to another folder' });
    expect(within(dialog).getByText('Where should q3.txt go?')).toBeTruthy();
    expect(mockMove).not.toHaveBeenCalled();
    /** The first voice other than the one the file is in is where it starts, with the file's own subfolder. */
    expect(within(dialog).getByTestId('files-move-target').textContent).toBe(
      'research/reports/q3.txt',
    );

    fireEvent.click(within(dialog).getByLabelText('ideas'));
    fireEvent.change(within(dialog).getByTestId('files-move-subfolder'), {
      target: { value: 'archive/2026' },
    });
    expect(within(dialog).getByTestId('files-move-target').textContent).toBe(
      'ideas/archive/2026/q3.txt',
    );
    fireEvent.click(within(dialog).getByTestId('files-move-confirm'));

    expect(mockMove).toHaveBeenCalledWith(
      { from: 'chat/reports/q3.txt', to: 'ideas/archive/2026/q3.txt' },
      expect.any(Object),
    );
  });

  it('refuses a subfolder that steps out, and a move to where the file already is', () => {
    renderView('/files/chat');
    fireEvent.click(action('chat/notes.txt', 'move'));
    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByTestId('files-move-confirm') as HTMLButtonElement;

    fireEvent.change(within(dialog).getByTestId('files-move-subfolder'), {
      target: { value: '../research' },
    });
    expect(within(dialog).getByRole('alert').textContent).toContain('not allowed');
    expect(confirm.disabled).toBe(true);

    fireEvent.click(within(dialog).getByLabelText('chat'));
    fireEvent.change(within(dialog).getByTestId('files-move-subfolder'), { target: { value: '' } });
    expect(within(dialog).getByText('It is already there.')).toBeTruthy();
    expect(confirm.disabled).toBe(true);
    expect(mockMove).not.toHaveBeenCalled();
  });

  it('words a move that was refused because the place is taken', () => {
    mockMoveState = {
      isError: true,
      error: { response: { status: 400, data: { code: 'WORKSPACE_TAKEN' } } },
    };
    renderView('/files/chat');
    fireEvent.click(action('chat/notes.txt', 'move'));
    expect(screen.getByTestId('files-move-error').textContent).toContain('already in that folder');
  });

  it('deletes to the trash without asking, says so, and puts the file back on Undo', () => {
    jest.useFakeTimers();
    try {
      mockDelete.mockImplementation((_input: unknown, options: Succeeds) =>
        options.onSuccess({ path: 'chat/notes.txt', trashId: '2026-12-19T10-00-00-000Z-ab12cd' }),
      );
      renderView('/files/chat');

      fireEvent.click(action('chat/notes.txt', 'delete'));

      expect(mockDelete).toHaveBeenCalledWith({ path: 'chat/notes.txt' }, expect.any(Object));
      const notice = screen.getByTestId('files-notice');
      expect(notice.textContent).toContain('notes.txt moved to the trash');
      fireEvent.click(screen.getByTestId('files-notice-undo'));
      expect(mockRestore).toHaveBeenCalledWith(
        { id: '2026-12-19T10-00-00-000Z-ab12cd', voice: 'chat' },
        expect.any(Object),
      );
      act(() => {
        jest.advanceTimersByTime(NOTICE_MS + 10);
      });
      expect(screen.queryByTestId('files-notice')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('deletes the open file from its preview and closes the preview', () => {
    mockDelete.mockImplementation((_input: unknown, options: Succeeds) =>
      options.onSuccess({ path: 'chat/notes.txt', trashId: '2026-12-19T10-00-00-000Z-ab12cd' }),
    );
    renderView('/files/chat?open=notes.txt');

    fireEvent.click(screen.getByTestId('files-preview-delete'));

    expect(mockDelete).toHaveBeenCalledWith({ path: 'chat/notes.txt' }, expect.any(Object));
    expect(where()).toBe('/files/chat');
    expect(screen.queryByTestId('files-preview')).toBeNull();
  });

  it('moves and downloads from the preview, and steps out of a current folder that is moved', () => {
    mockMove.mockImplementation((_input: unknown, options: Succeeds) => options.onSuccess({}));
    renderView('/files/chat?open=notes.txt');
    fireEvent.click(screen.getByTestId('files-preview-download'));
    expect(mockDownload).toHaveBeenCalledWith('chat/notes.txt');
    fireEvent.click(screen.getByTestId('files-preview-move'));
    fireEvent.click(screen.getByTestId('files-move-confirm'));
    expect(where()).toBe('/files/chat');

    fireEvent.click(treeFolder('chat/reports'));
    fireEvent.click(action('chat/reports', 'move'));
    fireEvent.click(screen.getByTestId('files-move-confirm'));
    expect(mockMove).toHaveBeenLastCalledWith(
      { from: 'chat/reports', to: 'research/reports' },
      expect.any(Object),
    );
    expect(where()).toBe('/files/chat');
  });

  it('opens the trash, restores an item to its voice with the id it was given, and says where it went', () => {
    mockRestore.mockImplementation((_input: unknown, options: Succeeds) =>
      options.onSuccess({ path: 'chat/reports/old.txt' }),
    );
    renderView('/files/chat');

    fireEvent.click(screen.getByTestId('files-open-trash'));

    expect(where()).toBe('/files/chat?view=trash');
    expect(screen.getAllByTestId('files-trash-row')).toHaveLength(2);
    fireEvent.click(
      within(screen.getAllByTestId('files-trash-row')[0]).getByTestId('files-restore'),
    );
    expect(mockRestore).toHaveBeenCalledWith(
      { id: '2026-12-18T10-00-00-000Z-aa11bb', voice: 'chat' },
      expect.any(Object),
    );
    expect(screen.getByTestId('files-notice').textContent).toContain(
      'Restored to chat/reports/old.txt',
    );
    fireEvent.click(screen.getByTestId('files-back-to-files'));
    expect(where()).toBe('/files/chat');
    expect(mockFolderCalls.some(([, enabled]) => !enabled)).toBe(true);
  });

  it('says why a restore was refused when something is at the item’s place', () => {
    mockRestoreState = {
      isError: true,
      error: { response: { status: 400, data: { code: 'WORKSPACE_TAKEN' } } },
    };
    renderView('/files?view=trash');
    expect(screen.getByTestId('files-restore-error').textContent).toContain(
      'already at its original place',
    );
  });

  it('says an empty trash is empty, and what lands in it', () => {
    mockTrash = { data: { items: [] }, isLoading: false, isError: false };
    renderView('/files?view=trash');
    expect(screen.getByTestId('files-trash-empty').textContent).toContain('The trash is empty');
  });

  it('is written in the person’s language', () => {
    renderView('/files/chat', 'it-IT');
    expect(screen.getByTestId('files-pick')).toHaveTextContent('Scegli un file');
    expect(screen.getByTestId('files-upload')).toHaveAccessibleName('Carica nella cartella chat');
    expect(screen.getByTestId('files-open-trash').textContent).toBe('Cestino');
  });

  it('shows each agent’s folder by its name, told apart and sorted by it, while addresses keep the id', () => {
    const own = `own-${'a'.repeat(24)}`;
    const deleted = `own-${'b'.repeat(24)}`;
    mockSpecs = [
      { name: 'main', label: 'Vera' },
      { name: 'acme', label: 'Studio' },
      { name: own, label: 'Studio' },
    ];
    const ids = ['main', 'acme', own, deleted, 'retired'];
    mockFolders = {
      '': listing(
        '',
        ids.map((id) => folder(id)),
      ),
      main: listing('main', [file('notes.txt', 11)]),
    };
    mockTrash = {
      data: { items: [{ ...TRASH[0], voice: deleted }] },
      isLoading: false,
      isError: false,
      refetch: jest.fn(),
    };
    renderView('/files/main');

    const roots = ids.map((id) => treeFolder(id));
    expect(roots.map((row) => row.getAttribute('title'))).toEqual([
      'Vera',
      'Studio (acme)',
      'Studio (yours)',
      'An agent you deleted',
      'retired',
    ]);
    const drawn = screen
      .getAllByTestId(/^files-tree-folder-/)
      .map((row) => row.getAttribute('title'));
    expect(drawn).toEqual([...drawn].sort((a, b) => (a ?? '').localeCompare(b ?? '')));
    expect(screen.getByText('Current folder: Vera')).toBeInTheDocument();
    expect(screen.getByTestId('files-upload')).toHaveAccessibleName('Upload to the folder Vera');
    expect(screen.getByTestId('files-upload')).toHaveAttribute(
      'title',
      'Upload to the folder Vera',
    );

    fireEvent.click(treeFolder(deleted));
    expect(where()).toBe(`/files/${deleted}`);

    fireEvent.click(screen.getByTestId('files-open-trash'));
    expect(screen.getByTestId('files-trash-table')).toHaveTextContent(
      'An agent you deleted/reports',
    );
  });
});
