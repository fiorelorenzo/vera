import { RecoilRoot } from 'recoil';
import '@testing-library/jest-dom';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { HelpRow } from '../help';
import FirstMinutes from '../FirstMinutes';
import store from '~/store';

const mockSave = jest.fn();
const mockEnd = jest.fn();
const mockSaveStep = jest.fn((..._args: unknown[]) => Promise.resolve());
let mockStatus: { step: string | null; ready: boolean; admin: boolean };
let mockVera: Record<string, unknown> | undefined;
let mockRows: HelpRow[] = [];
let mockInitiative = false;
let mockVeraError: unknown;
let mockHelpLoading = false;

jest.mock('~/data-provider', () => ({
  FIRST_MINUTES_STEPS: ['look', 'answer', 'tools', 'notify'],
  useFirstMinutesQuery: () => ({ data: mockStatus, isError: false, refetch: jest.fn() }),
  saveFirstMinutesStep: (step: string) => mockSaveStep(step),
  useGetStartupConfig: () => ({
    data: { initiativeEnabled: mockInitiative },
    isInitialLoading: false,
  }),
  useVeraQuery: () => ({
    data: mockVera,
    isInitialLoading: false,
    isError: mockVeraError != null,
    error: mockVeraError,
  }),
  useVeraSave: () => ({ save: mockSave, flush: jest.fn() }),
  settleVera: () => Promise.resolve(),
}));
jest.mock('../account', () => ({
  ...jest.requireActual('../account'),
  useEndFirstMinutes: () => mockEnd,
}));
jest.mock('../useHelp', () => () => ({
  rows: mockRows,
  state: { mine: [], signIns: [], may: {} },
  loading: mockHelpLoading,
}));
jest.mock('../ToolsStep', () => () => <div data-testid="tools-screen" />);
jest.mock('../NotifyStep', () => () => <div data-testid="notify-screen" />);
jest.mock('~/components/MyAgents/VeraLookSection', () => () => null);
jest.mock('~/components/Face', () => ({
  Face: () => <canvas />,
  useFaceConfig: () => ({}),
}));
jest.mock('~/routes/useAuthRedirect', () => () => ({
  user: { name: 'Elisa Fontana', email: 'elisa@example.com' },
  isAuthenticated: true,
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join('/')}` : key,
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

const vera = () => ({
  agentId: 'agent_v',
  look: { own: {}, starting: { character: 'bob' } },
  answer: {},
  off: [],
  services: [],
});

const mail: HelpRow = { kind: 'mail', connected: true, products: [] };

function Address() {
  const { pathname } = useLocation();
  return <p data-testid="address">{pathname}</p>;
}

const page = (path: string, lang: string) => (
  <QueryClientProvider client={new QueryClient()}>
    <RecoilRoot initializeState={({ set }) => set(store.lang, lang)}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/welcome/:step?" element={<FirstMinutes />} />
        </Routes>
        <Address />
      </MemoryRouter>
    </RecoilRoot>
  </QueryClientProvider>
);

const open = (path = '/welcome', lang = 'it') => render(page(path, lang));

const address = () => screen.getByTestId('address').textContent;
const heading = () => screen.getByRole('heading', { level: 1 }).textContent;
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
/** A press that ends the screens: what is still being saved is waited for first. */
const pressAway = (name: string) => act(async () => void press(name));

beforeEach(() => {
  jest.clearAllMocks();
  mockStatus = { step: 'look', ready: true, admin: false };
  mockVera = vera();
  mockRows = [mail];
  mockInitiative = false;
  mockVeraError = undefined;
  mockHelpLoading = false;
});

it('greets by first name, and Skip and back walk the screens, saving where the person is', () => {
  open();
  expect(address()).toBe('/welcome/look');
  expect(heading()).toBe('com_welcome_greeting:Elisa');
  expect(screen.getByText('com_welcome_progress:1/4')).toBeInTheDocument();
  press('com_ui_skip');
  expect(address()).toBe('/welcome/answer');
  expect(mockSaveStep).toHaveBeenLastCalledWith('answer');
  press('com_ui_back');
  expect(address()).toBe('/welcome/look');
  expect(mockSaveStep).toHaveBeenLastCalledWith('look');
  expect(mockSave).not.toHaveBeenCalled();
});

it('stays where the address says on a reload, and where the record says without one', () => {
  const { unmount } = open('/welcome/tools');
  expect(screen.getByTestId('tools-screen')).toBeInTheDocument();
  unmount();
  mockStatus.step = 'notify';
  open();
  expect(address()).toBe('/welcome/notify');
});

it('counts only the screens with something to offer', () => {
  mockRows = [];
  open('/welcome/answer');
  expect(screen.getByText('com_welcome_progress:2/3')).toBeInTheDocument();
  press('com_welcome_next');
  expect(address()).toBe('/welcome/notify');
});

it('asks how to address the person only where the language tells the two apart', () => {
  const { unmount } = open('/welcome/answer', 'it');
  expect(screen.getByText('com_welcome_answer_address')).toBeInTheDocument();
  unmount();
  open('/welcome/answer', 'en');
  expect(screen.queryByText('com_welcome_answer_address')).toBeNull();
});

it('ends on the new chat with a question by what is connected, not sent', async () => {
  jest.useFakeTimers().setSystemTime(new Date(2026, 11, 27, 15));
  open('/welcome/notify');
  await pressAway('com_welcome_start');
  expect(mockEnd).toHaveBeenCalledWith('/c/new?prompt=com_welcome_question_calendar');
  jest.useRealTimers();
});

it('can be left from any screen, with no question', async () => {
  open('/welcome/answer');
  await pressAway('com_welcome_leave');
  expect(mockEnd).toHaveBeenCalledWith('/c/new');
});

it('keeps an open screen when a read that failed is asked again', () => {
  const view = open('/welcome/tools');
  mockHelpLoading = true;
  view.rerender(page('/welcome/tools', 'it'));
  expect(screen.getByTestId('tools-screen')).toBeInTheDocument();
});

it('leaves the screen on the record as it was when her choices could not be read', () => {
  mockVera = undefined;
  mockVeraError = { response: { status: 500 } };
  open();
  expect(screen.getByTestId('tools-screen')).toBeInTheDocument();
  expect(mockSaveStep).not.toHaveBeenCalled();
});

it('holds an administrator with no model before the first screen, and only tells a member', () => {
  mockStatus = { step: 'look', ready: false, admin: true };
  const { unmount } = open();
  expect(heading()).toBe('com_welcome_model_title');
  expect(screen.queryByRole('button', { name: 'com_ui_skip' })).toBeNull();
  expect(screen.getByRole('button', { name: 'com_welcome_leave' })).toBeInTheDocument();
  expect(mockSaveStep).not.toHaveBeenCalled();
  unmount();
  mockStatus.admin = false;
  open();
  expect(screen.getByRole('status')).toHaveTextContent('com_welcome_model_member');
  expect(heading()).toBe('com_welcome_greeting:Elisa');
});
