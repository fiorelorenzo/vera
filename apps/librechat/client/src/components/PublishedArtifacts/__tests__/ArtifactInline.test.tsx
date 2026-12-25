import React from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import ArtifactInline from '../inline/ArtifactInline';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('@librechat/client', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { forwardRef } = require('react') as typeof import('react');
  return {
    Button: forwardRef<HTMLButtonElement, React.ButtonHTMLAttributes<HTMLButtonElement>>(
      (props, ref) => <button ref={ref} {...props} />,
    ),
    Spinner: () => null,
    OGDialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
      open ? <div role="dialog">{children}</div> : null,
    OGDialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    OGDialogTitle: ({ children }: { children?: React.ReactNode }) => <h2>{children}</h2>,
  };
});
jest.mock('../inline/ArtifactFrame', () => ({
  __esModule: true,
  default: ({
    slug,
    fill,
    onDisplayMode,
  }: {
    slug: string;
    fill?: boolean;
    onDisplayMode: (mode: string) => void;
  }) => (
    <button
      type="button"
      onClick={() => {
        /** A page that asks again before the history has moved. */
        onDisplayMode('inline');
        onDisplayMode('inline');
        onDisplayMode('inline');
      }}
    >{`view of ${slug}${fill ? ' full' : ''}`}</button>
  ),
}));
jest.mock('~/lib/assets/lazy', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { lazy } = require('react') as typeof import('react');
  return { lazyWithRecovery: lazy };
});

let mockPolicy: { enabled: boolean; sandboxUrl?: string };
const mockOpen = new Set<string>();
const mockReserve = jest.fn((key: string) => {
  if (mockOpen.size >= 1 && !mockOpen.has(key)) {
    return false;
  }
  mockOpen.add(key);
  return true;
});
const mockRelease = (key: string) => mockOpen.delete(key);
jest.mock('~/Providers/MCPAppsPolicyContext', () => ({
  useMCPAppsHost: () => ({
    policy: mockPolicy,
    reserveView: mockReserve,
    /** Stable, as the provider's are. */
    releaseView: mockRelease,
  }),
}));
jest.mock('~/Providers/MessagesViewContext', () => ({ useIsMessagesViewReadOnly: () => false }));

let back: () => void;
let path: string;
function Back() {
  const navigate = useNavigate();
  back = () => navigate(-1);
  path = useLocation().pathname;
  return null;
}

const draw = (cards = 1) =>
  render(
    <MemoryRouter initialEntries={['/before', '/c/1']} initialIndex={1}>
      <Back />
      {Array.from({ length: cards }, (_, i) => (
        <ArtifactInline key={i} slug={`sketch-${i}`} title="Sketch" />
      ))}
    </MemoryRouter>,
  );

const button = (name: string) => screen.getAllByRole('button', { name })[0];

beforeEach(() => {
  mockOpen.clear();
  mockPolicy = { enabled: true, sandboxUrl: 'https://apps.vera.example.test/api/mcp/sandbox' };
});

it('draws nothing where the installation serves no sandbox origin', () => {
  for (const policy of [{ enabled: false }, { enabled: true }]) {
    mockPolicy = policy;
    const { container, unmount } = draw();
    expect(container).toBeEmptyDOMElement();
    unmount();
  }
});

it('opens and closes under the card, and counts among the views open at once', async () => {
  draw(2);
  fireEvent.click(button('com_ui_artifact_inline_open'));
  expect(await screen.findByText('view of sketch-0')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'com_ui_artifact_inline_open' }));
  expect(screen.getByRole('alert')).toHaveTextContent('com_ui_mcp_app_at_capacity');
  expect(screen.queryByText('view of sketch-1')).not.toBeInTheDocument();

  fireEvent.click(button('com_ui_artifact_inline_close'));
  expect(screen.queryByText('view of sketch-0')).not.toBeInTheDocument();
  expect(mockOpen.size).toBe(0);
});

it('full screen is a step of the history, so back leaves it, and the inline view is put away meanwhile', async () => {
  draw();
  fireEvent.click(button('com_ui_artifact_inline_open'));
  await screen.findByText('view of sketch-0');
  fireEvent.click(button('com_ui_artifact_full_screen'));
  expect(await screen.findByText('view of sketch-0 full')).toBeInTheDocument();
  expect(screen.queryByText('view of sketch-0')).not.toBeInTheDocument();

  await act(async () => back());
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(await screen.findByText('view of sketch-0')).toBeInTheDocument();
});

it('takes one step back however often the view asks to leave full screen', async () => {
  draw();
  fireEvent.click(button('com_ui_artifact_inline_open'));
  await screen.findByText('view of sketch-0');
  fireEvent.click(button('com_ui_artifact_full_screen'));
  const view = await screen.findByText('view of sketch-0 full');
  await act(async () => {
    fireEvent.click(view);
  });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(path).toBe('/c/1');
});
