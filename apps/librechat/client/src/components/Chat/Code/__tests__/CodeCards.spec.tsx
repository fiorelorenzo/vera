import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import SurfaceView from '../../Surface/SurfaceView';
import RowList from '../../Initiative/RowList';
import { useFiledRow } from '../filedRow';
import { AuthContext } from '~/hooks/AuthContext';

function Filed() {
  const row = useFiledRow();
  return <RowList rows={row == null ? [] : [row]} label="Filed" />;
}

const view = {
  card: 'APP-1',
  project: 'app',
  state: 'running',
  run: 'r1',
  canStop: true,
};

const client = () => {
  const made = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  made.setQueryData([QueryKeys.startupConfig, true, 'default'], { codeEnabled: true });
  return made;
};

const show = (children: ReactNode) =>
  render(
    <QueryClientProvider client={client()}>
      <MemoryRouter>
        <AuthContext.Provider value={{ token: 't' } as never}>{children}</AuthContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );

const reply = (status: number, body: object) => ({ status, json: async () => body });

const surface = {
  fallback: 'APP-1',
  messages: [
    { version: '1.0', createSurface: { surfaceId: 's', catalogId: 'vera:catalog/v1' } },
    {
      version: '1.0',
      updateComponents: {
        surfaceId: 's',
        components: [{ id: 'root', component: 'vera.CodeRun', card: 'APP-1' }],
      },
    },
  ],
};

afterEach(cleanup);

describe('a run’s card', () => {
  const observer = window.IntersectionObserver;
  /** jsdom lays nothing out, so nothing is ever seen on screen: with no observer the card counts as seen. */
  beforeAll(() => {
    window.IntersectionObserver = undefined as never;
  });
  afterAll(() => {
    window.IntersectionObserver = observer;
  });

  it('draws the run from the service, and a stop on one that changed says so instead of acting', async () => {
    const calls: string[] = [];
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url}`);
      return (
        init?.method === 'POST'
          ? reply(409, { ...view, state: 'done', canStop: false, run: 'r2' })
          : reply(200, view)
      ) as never;
    }) as never;
    show(<SurfaceView document={surface} testId="surface" onPress={jest.fn()} />);
    const button = await screen.findByTestId('code-run-stop');
    await act(async () => {
      fireEvent.click(button);
    });
    expect(calls).toEqual([
      'GET /api/tenant/code/runs/APP-1',
      'POST /api/tenant/code/runs/APP-1/stop',
    ]);
    expect(screen.getByTestId('code-run-note').textContent).toContain('has changed');
    expect(screen.queryByTestId('code-run-stop')).toBeNull();
  });

  it('says why a queued card waits, and the machine it waits for by name', async () => {
    const waits = 'This card waits for the machine that has its session.';
    global.fetch = jest.fn(
      async () =>
        reply(200, {
          ...view,
          state: 'queued',
          runner: 'u1/64f0',
          machine: 'laptop',
          waits,
        }) as never,
    ) as never;
    show(<SurfaceView document={surface} testId="surface" onPress={jest.fn()} />);
    expect((await screen.findByTestId('code-run-waits')).textContent).toBe(waits);
    const facts = screen.getByTestId('code-run-facts').textContent;
    expect(facts).toContain('laptop');
    expect(facts).not.toContain('64f0');
  });
});

describe('the cards filed for a person', () => {
  it('are one line that opens their list, where each is put away and the daily notice is chosen', async () => {
    const filed = [1, 2, 3, 4].map((n) => ({
      id: `APP-${n}`,
      title: `T${n}`,
      url: 'https://linear.app/x',
    }));
    const posted: [string, string | undefined][] = [];
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posted.push([url, init.body as string]);
        return reply(200, { filed: filed.slice(1), digest: url.endsWith('/digest') }) as never;
      }
      return reply(200, { filed, digest: false }) as never;
    }) as never;
    show(<Filed />);
    const line = await screen.findByRole('button', { name: /I filed 4 cards|filed_count/ });
    expect(screen.queryByText('T1')).toBeNull();

    fireEvent.click(line);
    expect(screen.getAllByRole('link')).toHaveLength(4);

    await act(async () => {
      fireEvent.click(screen.getByRole('checkbox'));
    });
    expect(posted).toEqual([['/api/tenant/code/digest', expect.stringContaining('"on":true')]]);
    await waitFor(() =>
      expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true),
    );
    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(3));
  });
});
