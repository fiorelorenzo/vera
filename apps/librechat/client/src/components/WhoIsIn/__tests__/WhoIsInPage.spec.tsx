import { request } from 'librechat-data-provider';
import { render, screen, fireEvent, waitFor, within } from 'test/layout-test-utils';
import WhoIsInPage from '../WhoIsInPage';
import { entriesOf } from '../model';

jest.mock('~/hooks/AuthContext', () => ({
  AuthContextProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('~/hooks', () => ({
  useLocalize: jest.requireActual('~/hooks/useLocalize').default,
}));

const soon = () => new Date(Date.now() + 5 * 86_400_000).toISOString();
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const refused = (status: number) => Object.assign(new Error('refused'), { response: { status } });

const app = (id: string, name: string, more = {}) => ({
  id,
  name,
  publisher: 'claude.ai',
  known: true,
  createdAt: ago(2),
  expiresAt: soon(),
  lastUsedAt: null,
  endedAt: null,
  endedReason: null,
  ...more,
});

const switches = [
  {
    id: 'memory',
    kind: 'memory',
    most: 'write',
    level: 'closed',
    served: ['closed', 'read'],
  },
  { id: 'voice:nora', kind: 'voice', name: 'Nora', most: 'open', level: 'closed', served: [] },
];

const answers = (): Record<string, unknown> => ({
  '/tenant/outside/functions': { functions: switches },
  '/tenant/outside/apps': {
    apps: [app('g1', 'Claude Code'), app('g2', 'Old', { endedAt: ago(1), endedReason: 'closed' })],
  },
  '/api-keys': { keys: [{ id: 'k1', name: 'Invoices script', createdAt: ago(9) }] },
  '/machines': {
    machines: [
      { id: 'm1', name: 'laptop', createdAt: ago(9), lastSeenAt: ago(1), revokedAt: null },
      { id: 'm2', name: 'old box', createdAt: ago(90), lastSeenAt: null, revokedAt: ago(60) },
    ],
  },
  '/share': { links: [{ shareId: 's1', title: 'Trip', createdAt: ago(3), closesAt: soon() }] },
  '/artifacts/items': refused(403),
  '/tenant/guests': { guests: [{ id: 'u9', email: 'guest@example.com', expiresAt: soon() }] },
});

function serve(found = answers()) {
  return jest.spyOn(request, 'get').mockImplementation((url: string) => {
    const path = Object.keys(found).find((key) => url.split('?')[0].endsWith(`/api${key}`));
    const answer = found[path ?? ''];
    return answer instanceof Error
      ? Promise.reject(answer)
      : (Promise.resolve(answer) as Promise<never>);
  });
}

describe('who is in', () => {
  afterEach(() => jest.restoreAllMocks());

  it('lists what is in by kind, what ended, and leaves out what is not the person’s', async () => {
    serve();
    render(<WhoIsInPage />);
    for (const name of ['Claude Code', 'Invoices script', 'laptop', 'Trip', 'guest@example.com']) {
      expect(await screen.findByText(name)).toBeInTheDocument();
    }
    expect(screen.getByText('Old')).toBeInTheDocument();
    expect(screen.queryByText('old box')).toBeNull();
    expect(screen.queryByText(/Could not read/)).toBeNull();
    expect(screen.queryByText('Nora')).toBeNull();
  });

  it('says which kind could not be read instead of leaving it out', async () => {
    serve({ ...answers(), '/api-keys': refused(500) });
    render(<WhoIsInPage />);
    expect(await screen.findByText(/Could not read: Programs/)).toBeInTheDocument();
  });

  it('closes everything by each kind’s own route, once, and names what stayed open', async () => {
    serve();
    const removed = jest
      .spyOn(request, 'delete')
      .mockImplementation((url: string) =>
        url.includes('/machines/')
          ? Promise.reject(refused(500))
          : (Promise.resolve({}) as Promise<never>),
      );
    render(<WhoIsInPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close everything' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Close all 5' }));
    expect(await screen.findByText('Not closed: laptop. Try again.')).toBeInTheDocument();
    expect(removed.mock.calls.map(([url]) => url.replace(/^.*?\/api(?=\/)/, '')).sort()).toEqual([
      '/api-keys/k1',
      '/machines/m1',
      '/share/s1',
      '/tenant/guests/u9',
      '/tenant/outside/apps',
    ]);
  });

  it('closes one in one press, and takes one already gone as closed', async () => {
    serve();
    const removed = jest.spyOn(request, 'delete').mockRejectedValue(refused(404));
    render(<WhoIsInPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close Claude Code' }));
    expect(await screen.findByText('Claude Code is closed.')).toBeInTheDocument();
    expect(removed).toHaveBeenCalledTimes(1);
    expect(removed.mock.calls[0][0]).toContain('/tenant/outside/apps/g1');
  });

  it('asks before opening a function to apps that are in, naming them', async () => {
    serve();
    const put = jest.spyOn(request, 'put').mockResolvedValue({ functions: switches });
    render(<WhoIsInPage />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Memory' }), {
      target: { value: 'read' },
    });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Claude Code')).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open to 1 app' }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(expect.stringContaining('/tenant/outside/functions'), {
        levels: { memory: 'read' },
      }),
    );
  });
});

describe('what counts as in', () => {
  it('takes a passed end as ended and forgets what ended over thirty days ago', () => {
    const entries = entriesOf({
      keys: [
        { id: 'a', name: 'lately', createdAt: ago(40), expiresAt: ago(2) },
        { id: 'b', name: 'long ago', createdAt: ago(90), expiresAt: ago(31) },
      ],
      artifacts: [
        {
          slug: 'p',
          title: 'page',
          createdAt: ago(100),
          role: 'owner',
          public: false,
          publicExpiresAt: ago(3),
        },
        { slug: 'q', title: 'theirs', createdAt: ago(1), role: 'reader', public: true },
      ],
    });
    expect(entries.map(({ name, endedReason }) => [name, endedReason])).toEqual([
      ['lately', 'expired'],
      ['page', 'expired'],
    ]);
  });
});
