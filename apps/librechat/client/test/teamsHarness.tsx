/** Renders a team screen for a spec, with its own query cache and the addresses the screens lead to. */
import React from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';

function Address() {
  const { pathname, search } = useLocation();
  return <p data-testid="address">{`${pathname}${search}`}</p>;
}

export function renderTeams(
  element: React.ReactElement,
  {
    at = '/',
    path = '*',
    client = new QueryClient({ logger: { log() {}, warn() {}, error() {} } }),
  } = {},
) {
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[at]}>
        <Routes>
          <Route path={path} element={element} />
          {path === '*' ? null : <Route path="*" element={<div />} />}
        </Routes>
        <Address />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, client };
}
