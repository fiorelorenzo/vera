import React from 'react';
import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import Voices from '../areas/Voices';
import { EMPTY_STAGED } from '../ops';
import type { AreaProps } from '../areas/types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
jest.mock('~/components/Logo', () => ({ Logo: () => null }));
// The editor's other parts have their own tests; here only which servers a voice is offered, and in which group.
jest.mock('../AvatarEditor', () => ({ AvatarEditor: () => null }));
jest.mock('../voices/FaceEditor', () => ({ FaceEditor: () => null }));
jest.mock('../Editors', () => ({ TextFileEditor: () => null }));
jest.mock('../ToolsEditor', () => ({ ToolsEditor: () => null }));
jest.mock('../VoiceAvatar', () => ({ VoiceAvatar: () => null }));
jest.mock('../models/Defaults', () => ({ VoiceModelControl: () => null }));
jest.mock('../voices/AgentsChoice', () => ({
  AgentsChoice: () => <div data-testid="agents-choice" />,
  agentsModeOf: () => 'none',
}));

const servers = [
  {
    name: 'linear',
    transport: { kind: 'streamable-http', url: 'https://mcp.linear.example/mcp' },
    auth: { kind: 'oauth' },
  },
  { name: 'browser-studio', transport: { kind: 'stdio', command: 'node', args: [] } },
  { name: 'websearch', transport: { kind: 'streamable-http', url: 'http://127.0.0.1:8320/mcp' } },
  { name: 'dispatch', transport: { kind: 'streamable-http', url: 'http://127.0.0.1:8319/mcp' } },
];

const props = (onChange = jest.fn()): AreaProps => ({
  schema: {},
  state: {
    revision: 'r1',
    config: {
      voices: [{ id: 'studio', label: { en: 'Studio' }, servers: ['linear', 'dispatch'] }],
      servers,
      roles: [],
      credentials: {},
    },
    credentials: [],
    jobs: [],
    capabilities: ['settings.read', 'settings.write'],
  },
  staged: EMPTY_STAGED,
  lang: 'en',
  canWrite: true,
  catalog: { servers: {}, own: {} },
  onChange,
  onFile: jest.fn(),
  onJob: jest.fn(),
});

it("offers the installation's own services to a voice, and ticking one keeps the voice's other mounts", () => {
  const onChange = jest.fn();
  render(<Voices {...props(onChange)} />);
  fireEvent.click(screen.getByText('Studio'));
  const group = screen.getByRole('group', { name: /Installation tools this agent may use/ });
  const websearch = within(group).getByRole('checkbox', { name: /websearch/i });
  fireEvent.click(websearch);
  expect(onChange).toHaveBeenLastCalledWith(
    ['voices', 0, 'servers'],
    expect.arrayContaining(['linear', 'dispatch', 'websearch']),
  );
});

it('offers no choice of where agents are made where there is one builder', () => {
  const { rerender } = render(<Voices {...props()} />);
  expect(screen.getByTestId('agents-choice')).toBeInTheDocument();
  rerender(<Voices {...props()} oneBuilder />);
  expect(screen.queryByTestId('agents-choice')).not.toBeInTheDocument();
});
