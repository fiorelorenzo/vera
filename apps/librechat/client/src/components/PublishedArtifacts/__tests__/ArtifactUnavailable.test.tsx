import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, render, screen } from '@testing-library/react';
import ArtifactUnavailable from '../ArtifactUnavailable';

/** The session the page reads, and the language its strings come in; set by each test (`mock` lets the factories reach them). */
const mockAuth = { isAuthReady: true, isAuthenticated: false };
const mockLang = { current: 'en' };

/** The real strings of both locales. */
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string) => (mockLang.current === 'it' ? it : en)[key] ?? key,
    useAuthContext: () => mockAuth,
    useDocumentTitle: jest.fn(),
  };
});
jest.mock('@librechat/client', () => ({
  Button: ({ children, asChild }: { children: React.ReactNode; asChild?: boolean }) =>
    asChild ? <>{children}</> : <button type="button">{children}</button>,
}));

function renderAs(state: Partial<typeof mockAuth>, lang = 'en') {
  Object.assign(mockAuth, { isAuthReady: true, isAuthenticated: false }, state);
  mockLang.current = lang;
  return render(
    <MemoryRouter>
      <ArtifactUnavailable />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  mockLang.current = 'en';
});

describe('the page of a public artifact link that no longer opens (LOR-879)', () => {
  it('tells a visitor who is not signed in what happened and what to do, with a quiet way in', () => {
    renderAs({ isAuthenticated: false });
    expect(screen.getByRole('heading').textContent).toBe('This link no longer works');
    expect(screen.getByTestId('artifact-unavailable').textContent).toContain(
      'Ask them for a new link.',
    );
    expect(screen.getByTestId('artifact-unavailable-sign-in').getAttribute('href')).toBe('/login');
    expect(screen.queryByTestId('artifact-unavailable-list')).toBeNull();
    expect(screen.queryByTestId('artifact-unavailable-signed-in')).toBeNull();
  });

  it('gives a signed-in person the way to their artifacts instead of a sign-in link', () => {
    renderAs({ isAuthenticated: true });
    expect(screen.getByTestId('artifact-unavailable-list').getAttribute('href')).toBe('/artifacts');
    expect(screen.getByTestId('artifact-unavailable-signed-in')).toBeTruthy();
    expect(screen.queryByTestId('artifact-unavailable-sign-in')).toBeNull();
  });

  it('offers neither until it knows whether there is a session, and speaks Italian', () => {
    renderAs({ isAuthReady: false }, 'it');
    expect(screen.getByRole('heading').textContent).toBe('Questo link non funziona più');
    expect(screen.queryByTestId('artifact-unavailable-list')).toBeNull();
    expect(screen.queryByTestId('artifact-unavailable-sign-in')).toBeNull();
  });
});
