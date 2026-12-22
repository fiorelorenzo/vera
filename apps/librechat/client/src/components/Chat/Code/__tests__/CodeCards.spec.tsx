import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import SurfaceView from '../../Surface/SurfaceView';
import FiledCards from '../FiledCards';
import { AuthContext } from '~/hooks/AuthContext';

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
      <AuthContext.Provider value={{ token: 't' } as never}>{children}</AuthContext.Provider>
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
    await act(async () => {
      fireEvent.click(await screen.findByTestId('code-run-stop'));
    });
    expect(calls).toEqual([
      'GET /api/tenant/code/runs/APP-1',
      'POST /api/tenant/code/runs/APP-1/stop',
    ]);
    expect(screen.getByTestId('code-run-note').textContent).toContain('has changed');
    expect(screen.queryByTestId('code-run-stop')).toBeNull();
  });
});

describe('the cards filed for a person', () => {
  it('are shown three at a time, put away, and told once a day when asked', async () => {
    const filed = [1, 2, 3, 4].map((n) => ({
      id: `APP-${n}`,
      title: `T${n}`,
      url: 'https://linear.app/x',
    }));
    const posted: [string, string | undefined][] = [];
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posted.push([url, init.body as string]);
        return reply(200, { filed: filed.slice(1), digest: true }) as never;
      }
      return reply(200, { filed, digest: false }) as never;
    }) as never;
    show(<FiledCards />);
    expect(await screen.findAllByTestId('filed-card')).toHaveLength(3);
    await act(async () => {
      fireEvent.click(screen.getByTestId('filed-digest'));
    });
    expect(posted).toEqual([['/api/tenant/code/digest', '{"on":true}']]);
    expect((screen.getByTestId('filed-digest') as HTMLInputElement).checked).toBe(true);
  });
});
