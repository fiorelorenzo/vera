import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Tools } from 'librechat-data-provider';
import type { TAttachment } from 'librechat-data-provider';
import ResultSurfaces from '../ResultSurfaces';

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => jest.fn(),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<number, string>) =>
    values == null ? key : `${key} ${values[0]}`,
}));
jest.mock('~/hooks/MCP', () => ({
  useMCPServerTitles: () => new Map([['listings', 'Listings of the agency']]),
}));
jest.mock('~/Providers', () => ({
  useMessageContext: () => ({ isSubmitting: false, isLatestMessage: true }),
}));
jest.mock('~/components/Chat/Messages/Content/ToolResultCards/ToolResultCard', () => ({
  CardErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ToolResultCardView: () => null,
}));
jest.mock('~/components/Chat/Messages/Content/ToolResultCards/BrowserSessions', () => ({
  BrowserSessionOfProfile: () => null,
}));

afterEach(cleanup);

const button = (id: string, name: string) => [
  { id, component: 'Button', child: `${id}t`, action: { event: { name } } },
  { id: `${id}t`, component: 'Text', text: id },
];
const attachment = (document: unknown): TAttachment =>
  ({
    type: Tools.a2ui,
    toolCallId: 'toolu_1',
    messageId: 'm',
    [Tools.a2ui]: document,
  }) as TAttachment;

it('draws a server’s surface with no button that answers, and closes it on dismiss', () => {
  const components = [
    { id: 'root', component: 'Column', children: ['title', 'reply', 'close'] },
    { id: 'title', component: 'Text', text: 'Three listings' },
    ...button('reply', 'answer'),
    ...button('close', 'dismiss'),
  ];
  render(
    <ResultSurfaces
      attachments={[
        attachment({
          server: 'listings',
          fallback: 'Listings.',
          messages: [{ version: '1.0', createSurface: { surfaceId: 's', components } }],
        }),
      ]}
    />,
  );
  expect(screen.getByText('com_ui_surface_origin Listings of the agency')).toBeTruthy();
  expect(screen.getByText('Three listings')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'reply' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'close' }));
  expect(screen.queryByText('Three listings')).toBeNull();
});

it('shows only the text of a surface the head could not read', () => {
  render(<ResultSurfaces attachments={[attachment({ messages: [], fallback: 'Listings.' })]} />);
  expect(screen.getByTestId('surface-fallback').textContent).toBe('Listings.');
});

it('does not name the artifacts service above the product’s own card', () => {
  const components = [{ id: 'root', component: 'Text', text: 'A page' }];
  render(
    <ResultSurfaces
      attachments={[
        attachment({
          server: 'artifacts',
          fallback: 'A page.',
          messages: [{ version: '1.0', createSurface: { surfaceId: 's', components } }],
        }),
      ]}
    />,
  );
  expect(screen.getByText('A page')).toBeTruthy();
  expect(screen.queryByText(/com_ui_surface_origin/)).toBeNull();
});
