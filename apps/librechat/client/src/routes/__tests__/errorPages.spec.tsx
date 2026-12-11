import React from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import NotFound from '../NotFound';
import RouteErrorBoundary from '../RouteErrorBoundary';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useDocumentTitle: jest.fn(),
}));
jest.mock('~/components/PageShell/PageShell', () => ({
  __esModule: true,
  default: ({ title, children }: { title: string; children: React.ReactNode }) => (
    <main>
      <h1 data-testid="not-found-title">{title}</h1>
      {children}
    </main>
  ),
}));

describe('error pages', () => {
  it('shows the not-found page with one way back for an unknown path', () => {
    const router = createMemoryRouter(
      [
        { path: '/c/new', element: null },
        { path: '*', element: <NotFound /> },
      ],
      { initialEntries: ['/tasks'] },
    );
    render(<RouterProvider router={router} />);
    expect(screen.getByTestId('not-found-title').textContent).toBe('com_error_not_found_title');
    expect(screen.getByTestId('not-found-action').getAttribute('href')).toBe('/c/new');
  });

  it('shows the crash page with the message folded and no stack when a render throws', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const Boom = () => {
      throw new Error('kaboom');
    };
    const router = createMemoryRouter(
      [{ path: '/', element: <Boom />, errorElement: <RouteErrorBoundary /> }],
      { initialEntries: ['/'] },
    );
    render(<RouterProvider router={router} />);
    spy.mockRestore();
    expect(screen.getByTestId('crash-page')).toBeTruthy();
    expect(screen.getByTestId('crash-message').textContent).toContain('kaboom');
    expect(screen.getByTestId('crash-message').textContent).not.toMatch(/\bat\s/);
    expect(screen.getByText('com_error_reload')).toBeTruthy();
    expect(screen.queryByText(/download/i)).toBeNull();
  });
});
