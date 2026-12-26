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
  '/artifacts/public-links': refused(404),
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

  /** What a delete that succeeds takes off the answers, so the last read of a close-all finds it gone. */
  const gone = (found: Record<string, unknown>, url: string) => {
    const lists: Array<[string, string, string]> = [
      ['/tenant/outside/apps', '/tenant/outside/apps', 'apps'],
      ['/api-keys/', '/api-keys', 'keys'],
      ['/share/', '/share', 'links'],
      ['/tenant/guests/', '/tenant/guests', 'guests'],
    ];
    const hit = lists.find(([prefix]) => url.includes(`/api${prefix}`));
    if (!hit) {
      return;
    }
    const [prefix, key, field] = hit;
    const rows = (found[key] as Record<string, Array<{ id?: string; shareId?: string }>>)[field];
    const id = url.split('/').pop();
    found[key] = {
      [field]: prefix.endsWith('/') ? rows.filter((row) => (row.id ?? row.shareId) !== id) : [],
    };
  };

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

  it('names each connector, says which the administrator keeps closed and which needs a sign-in', async () => {
    const connector = (name: string, more = {}) => ({
      id: `connector:${name}`,
      kind: 'connector',
      name,
      most: 'read',
      level: 'closed',
      served: ['closed', 'read'],
      ...more,
    });
    serve({
      ...answers(),
      '/tenant/outside/functions': {
        functions: [
          connector('Calendar', { level: 'read' }),
          connector('Mail', { signIn: true }),
          connector('Payments', { most: 'closed', signIn: true }),
        ],
      },
    });
    render(<WhoIsInPage />);
    expect(await screen.findByRole('combobox', { name: 'Calendar' })).toHaveValue('read');
    const row = (name: string) => screen.getByText(name, { selector: 'span[id]' }).closest('li');
    expect(within(row('Mail') as HTMLElement).getByRole('link')).toHaveAttribute(
      'href',
      '/settings?area=my-connections',
    );
    expect(row('Payments')).toHaveTextContent('Closed by your administrator');
    expect(within(row('Payments') as HTMLElement).queryByRole('link')).toBeNull();
    expect(within(row('Calendar') as HTMLElement).queryByRole('link')).toBeNull();
  });

  it('says of a program key which voices it asks, and that it was made before the rules', async () => {
    serve({
      ...answers(),
      '/tenant/outside/functions': {
        functions: [{ ...switches[1], level: 'open', served: ['closed', 'open'] }],
      },
      '/api-keys': {
        keys: [
          { id: 'k1', name: 'Old script', createdAt: ago(9), old: true },
          { id: 'k2', name: 'Stopped script', createdAt: ago(9), old: true, closed: 'rules' },
        ],
      },
    });
    render(<WhoIsInPage />);
    expect(await screen.findByRole('combobox', { name: 'Asking Nora' })).toHaveValue('open');
    const row = screen.getByTestId('who-key-k1');
    expect(row).toHaveTextContent('Asking Nora');
    expect(row).toHaveTextContent('made before the access rules');
    /* One the rules closed is no longer in, and says what to do. */
    expect(screen.queryByTestId('who-key-k2')).toBeNull();
    expect(screen.getByText('Stopped script').closest('li')).toHaveTextContent(
      'Closed: made before the access rules. Make a new one.',
    );
    /* Apps cannot ask a voice yet, so none is said to reach one. */
    expect(screen.getByTestId('who-app-g1')).toHaveTextContent('Nothing for now');
  });

  it('says which kind could not be read instead of leaving it out', async () => {
    serve({ ...answers(), '/api-keys': refused(500) });
    render(<WhoIsInPage />);
    expect(await screen.findByText(/Could not read: Programs/)).toBeInTheDocument();
  });

  it('closes everything by each kind’s own route, once, and names what stayed open', async () => {
    const found = answers();
    serve(found);
    const removed = jest.spyOn(request, 'delete').mockImplementation((url: string) => {
      if (url.endsWith('/machines/m1')) {
        return Promise.reject(refused(500));
      }
      gone(found, url);
      return Promise.resolve({}) as Promise<never>;
    });
    render(<WhoIsInPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close everything' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close everything' }),
    );
    expect(await screen.findByText('Not closed: laptop. Try again.')).toBeInTheDocument();
    expect(removed.mock.calls.map(([url]) => url.replace(/^.*?\/api(?=\/)/, '')).sort()).toEqual([
      '/api-keys/k1',
      '/machines/m1',
      '/machines/tickets',
      '/share/s1',
      '/tenant/guests/u9',
      '/tenant/outside/apps',
    ]);
  });

  it('names a kind it is refused rather than leave it out, and never says nobody is in', async () => {
    serve({
      ...answers(),
      '/tenant/outside/apps': { apps: [] },
      '/api-keys': { keys: [] },
      '/machines': refused(403),
    });
    render(<WhoIsInPage />);
    expect(await screen.findByText(/Could not read: Your machines/)).toBeInTheDocument();
    expect(screen.queryByText('Nobody is in')).toBeNull();
  });

  it('closes what came in since the list was drawn, names what arrives while closing, and always closes the apps', async () => {
    const found: Record<string, unknown> = { ...answers(), '/tenant/outside/apps': { apps: [] } };
    serve(found);
    const late = { id: 'k2', name: 'Late script', createdAt: ago(0) };
    const later = { id: 'k3', name: 'Later script', createdAt: ago(0) };
    const removed = jest.spyOn(request, 'delete').mockImplementation((url: string) => {
      gone(found, url);
      if (url.endsWith('/api-keys/k2')) {
        found['/api-keys'] = { keys: [later] };
      }
      return Promise.resolve({}) as Promise<never>;
    });
    render(<WhoIsInPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close everything' }));
    found['/api-keys'] = { keys: [late] };
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close everything' }),
    );
    expect(await screen.findByText(/Not closed: .*Later script/)).toBeInTheDocument();
    const paths = removed.mock.calls.map(([url]) => url.replace(/^.*?\/api(?=\/)/, ''));
    expect(paths).toContain('/api-keys/k2');
    expect(paths).toContain('/tenant/outside/apps');
    expect(paths[0]).toBe('/machines/tickets');
  });

  it('still lists who is in when the switches cannot be read', async () => {
    serve({ ...answers(), '/tenant/outside/functions': refused(500) });
    render(<WhoIsInPage />);
    expect(await screen.findByText('Claude Code')).toBeInTheDocument();
    expect(screen.getByText('What is open could not be read. Try again.')).toBeInTheDocument();
  });

  it('asks before opening a function when the apps could not be read, and says so', async () => {
    serve({ ...answers(), '/tenant/outside/apps': refused(500) });
    const put = jest.spyOn(request, 'put').mockResolvedValue({ functions: switches });
    render(<WhoIsInPage />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Memory' }), {
      target: { value: 'read' },
    });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/could not be read/)).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
  });

  it('says nothing will ask before turning on writing, with no app in too', async () => {
    serve({
      ...answers(),
      '/tenant/outside/apps': { apps: [] },
      '/tenant/outside/functions': {
        functions: [{ ...switches[0], level: 'read', served: ['closed', 'read', 'write'] }],
      },
    });
    const put = jest.spyOn(request, 'put').mockResolvedValue({ functions: switches });
    render(<WhoIsInPage />);
    await screen.findByRole('option', { name: 'Write' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Memory' }), {
      target: { value: 'write' },
    });
    expect(await screen.findByText('Let it write: Memory?')).toBeInTheDocument();
    expect(screen.getByText(/write or send is done without asking you/)).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(expect.stringContaining('/tenant/outside/functions'), {
        levels: { memory: 'write' },
      }),
    );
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

  it('asks what happens to what an app remembered before closing it, and puts it back', async () => {
    const found = {
      ...answers(),
      '/tenant/outside/apps': {
        apps: [
          app('g1', 'Claude Code', { memories: { saved: 3, removed: 0 } }),
          app('g2', 'Old', {
            endedAt: ago(1),
            endedReason: 'closed',
            memories: { saved: 0, removed: 2 },
          }),
        ],
      },
    };
    serve(found);
    const removed = jest.spyOn(request, 'delete').mockResolvedValue({ closed: 1 });
    const posted = jest.spyOn(request, 'post').mockResolvedValue({ saved: 0, removed: 3 });
    render(<WhoIsInPage />);
    /* The line of what ended says the counts are in. */
    await screen.findByRole('button', { name: 'Put back' });
    fireEvent.click(screen.getByRole('button', { name: 'Close Claude Code' }));
    expect(await screen.findByText(/It saved 3 memories/)).toBeInTheDocument();
    expect(removed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close and remove them' }));
    await waitFor(() =>
      expect(posted).toHaveBeenCalledWith(expect.stringContaining('/outside/apps/g1/memories'), {
        remove: true,
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Put back' }));
    await waitFor(() =>
      expect(posted).toHaveBeenLastCalledWith(
        expect.stringContaining('/outside/apps/g2/memories'),
        { remove: false },
      ),
    );
  });

  it('says why nothing can be counted while the memory is paused, and closes', async () => {
    serve({
      ...answers(),
      '/tenant/outside/apps': {
        apps: [app('g3', 'Agenda', { memories: { paused: true } })],
      },
    });
    const removed = jest.spyOn(request, 'delete').mockResolvedValue({ closed: 1 });
    const posted = jest.spyOn(request, 'post');
    render(<WhoIsInPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close Agenda' }));
    expect(await screen.findByText(/memory is paused/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close it' }));
    await waitFor(() => expect(removed).toHaveBeenCalledTimes(1));
    expect(posted).not.toHaveBeenCalled();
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
