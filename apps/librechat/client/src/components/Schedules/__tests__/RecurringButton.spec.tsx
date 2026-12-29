import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import RecurringButton from '../RecurringButton';

let mockEnabled = true;
let mockCanCreate = true;
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string) => en[key] ?? key,
    useHasAccess: () => mockCanCreate,
  };
});
let mockStartup: Record<string, unknown> = { interface: {} };
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
}));
let mockAgents: Record<string, object> | undefined;
jest.mock('~/Providers/AgentsMapContext', () => ({ useAgentsMapContext: () => mockAgents }));
jest.mock('../useSchedulesEntry', () => ({ useSchedulesEnabled: () => mockEnabled }));

function Landing() {
  const location = useLocation();
  return <pre data-testid="landing">{JSON.stringify(location.state)}</pre>;
}

const renderButton = (
  text: string,
  conversation: { endpoint?: string; agent_id?: string } | null,
) =>
  render(
    <MemoryRouter initialEntries={['/c/abc']}>
      <Routes>
        <Route
          path="/c/abc"
          element={<RecurringButton text={text} conversation={conversation as never} isLast />}
        />
        <Route path="/schedules" element={<Landing />} />
      </Routes>
    </MemoryRouter>,
  );

beforeEach(() => {
  mockEnabled = true;
  mockCanCreate = true;
  mockStartup = { interface: {} };
  mockAgents = undefined;
});

describe('Rendi ricorrente', () => {
  it('opens the schedules page on the voice of the chat and the words of the message, and creates nothing itself', () => {
    renderButton('  Summarise the digital health news.  ', {
      endpoint: 'agents',
      agent_id: 'agent-9',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Make recurring' }));
    expect(JSON.parse(screen.getByTestId('landing').textContent ?? '')).toEqual({
      prefill: { prompt: 'Summarise the digital health news.', agent_id: 'agent-9' },
    });
  });

  it('does not carry an agent offered nowhere', () => {
    mockStartup = {
      interface: {},
      modelSpecs: { list: [{ name: 'start', default: true, preset: { agent_id: 'agent-start' } }] },
    };
    mockAgents = { 'agent-old': { notOffered: true } };
    renderButton('Summarise', { endpoint: 'agents', agent_id: 'agent-old' });
    fireEvent.click(screen.getByRole('button', { name: 'Make recurring' }));
    expect(JSON.parse(screen.getByTestId('landing').textContent ?? '')).toEqual({
      prefill: { prompt: 'Summarise', agent_id: 'agent-start' },
    });
  });

  it('opens on the start voice when the chat was with a voice the picker hides', () => {
    mockStartup = {
      interface: {},
      voicePicker: false,
      modelSpecs: {
        list: [
          { name: 'start', default: true, preset: { agent_id: 'agent-start' } },
          { name: 'other', preset: { agent_id: 'agent-other' } },
        ],
      },
    };
    renderButton('Summarise', { endpoint: 'agents', agent_id: 'agent-other' });
    fireEvent.click(screen.getByRole('button', { name: 'Make recurring' }));
    expect(JSON.parse(screen.getByTestId('landing').textContent ?? '')).toEqual({
      prefill: { prompt: 'Summarise', agent_id: 'agent-start' },
    });
  });

  it('leaves the voice to the person when the chat was not with a voice', () => {
    renderButton('Summarise', { endpoint: 'openAI', agent_id: 'stale' });
    fireEvent.click(screen.getByRole('button', { name: 'Make recurring' }));
    expect(JSON.parse(screen.getByTestId('landing').textContent ?? '')).toEqual({
      prefill: { prompt: 'Summarise' },
    });
  });

  it.each([
    ['scheduled chats are off', () => (mockEnabled = false), 'text'],
    ['the role may not create', () => (mockCanCreate = false), 'text'],
    ['the message has no words', () => undefined, '   '],
  ])('is not offered when %s', (_label, setup, text) => {
    setup();
    renderButton(text, { endpoint: 'agents', agent_id: 'a' });
    expect(screen.queryByRole('button')).toBeNull();
  });
});
