import React from 'react';
import fs from 'fs';
import path from 'path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SURFACE_CATALOG, SURFACE_LIMITS } from 'librechat-data-provider';
import { SURFACE_RENDERERS } from '../renderers';
import SurfaceView from '../SurfaceView';

const mockNavigate = jest.fn();
jest.mock('~/hooks/useCodeCards', () => ({
  useCodeRun: () => ({ run: undefined, loading: true, failed: false, stop: jest.fn() }),
}));
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<number, string>) =>
      (en[key] ?? key).replace('{{0}}', values?.[0] ?? ''),
  };
});
jest.mock('~/components/Chat/Messages/Content/ToolResultCards/ToolResultCard', () => ({
  CardErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ToolResultCardView: ({ data }: { data: { kind: string } }) => (
    <div data-testid={`${data.kind}-card`} />
  ),
}));
jest.mock('~/components/Chat/Messages/Content/ToolResultCards/BrowserSessions', () => ({
  BrowserSessionOfProfile: () => null,
}));

/** The conformance fixtures of the card language, shared with the validator's own spec. */
const FIXTURES = path.resolve(
  __dirname,
  '../../../../../../packages/data-provider/src/a2ui/fixtures',
);
const fixture = (name: string): { fallback: string } =>
  JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));
const names = (group: string): string[] =>
  fs.readdirSync(path.join(FIXTURES, group)).map((file) => `${group}/${file.replace('.json', '')}`);

beforeEach(() => jest.clearAllMocks());
afterEach(cleanup);

it('has a renderer for every component of the catalog and no other', () => {
  expect(Object.keys(SURFACE_RENDERERS).sort()).toEqual(Object.keys(SURFACE_CATALOG).sort());
});

/** Invented tool results, as the head would resolve them for the embedded cards. */
const RESULTS = {
  '/linear': {
    issues: [{ id: 'ENG-12', title: 'Draw the card language', statusType: 'started' }],
    hasNextPage: false,
  },
  '/calendar': [
    "Successfully retrieved 1 events from calendar 'primary' for sam@example.com:",
    '- "Visit" (Starts: 2026-12-24T10:00:00+01:00, Ends: 2026-12-24T11:00:00+01:00) ID: a1 | Link: https://www.google.com/calendar/event?eid=a1',
  ].join('\n'),
  '/stripe': {
    object: 'list',
    has_more: false,
    data: [
      {
        id: 'in_1Example',
        object: 'invoice',
        number: 'A-0001',
        customer_name: 'Acme Ltd',
        amount_due: 1200,
        currency: 'eur',
        status: 'paid',
        created: 1766000000,
      },
    ],
  },
};

it.each(names('valid'))('draws %s with no element that loads a remote address', (name) => {
  const { container } = render(<SurfaceView document={fixture(name)} resolved={RESULTS} />);
  expect(screen.queryByTestId('surface-fallback')).not.toBeInTheDocument();
  expect(container.querySelector('img, iframe, video, audio, [src]')).toBeNull();
});

it.each(names('invalid'))('draws the text fallback of %s and nothing else', (name) => {
  const document = fixture(name);
  render(<SurfaceView document={document} />);
  expect(screen.getByTestId('surface-fallback')).toHaveTextContent(document.fallback);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});

it('shows strings as text, never as markup', () => {
  const { container } = render(
    <SurfaceView
      document={{
        fallback: 'x',
        messages: [
          {
            version: '1.0',
            createSurface: {
              surfaceId: 's',
              components: [
                {
                  id: 'root',
                  component: 'Text',
                  text: '<img src=x onerror=alert(1)> ![p](https://example.com/p.png)',
                },
              ],
            },
          },
        ],
      }}
    />,
  );
  expect(container.querySelector('img')).toBeNull();
});

it('keeps every answering button off when no host carries the action out', () => {
  render(<SurfaceView document={fixture('valid/picker')} />);
  expect(screen.getByRole('button', { name: 'Prepare the draft' })).toBeDisabled();
});

it('sends what was chosen and typed with the button that was pressed', () => {
  const onPress = jest.fn();
  render(
    <SurfaceView
      document={fixture('valid/picker')}
      state="waiting"
      accepts={['answer']}
      onPress={onPress}
    />,
  );
  fireEvent.click(screen.getByRole('radio', { name: /Garden flat/ }));
  fireEvent.click(screen.getByRole('radio', { name: 'Later' }));
  fireEvent.click(screen.getByRole('button', { name: 'Prepare the draft' }));
  expect(onPress).toHaveBeenCalledWith({
    componentId: 'go',
    label: 'Prepare the draft',
    action: { name: 'answer', context: {} },
    values: { homes: ['b'], when: ['later'] },
  });
});

it('sends the edited body of a draft', () => {
  const onPress = jest.fn();
  render(
    <SurfaceView
      document={fixture('valid/message-draft')}
      accepts={['answer']}
      onPress={onPress}
    />,
  );
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Shorter.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(onPress.mock.calls[0][0].action.context).toEqual({ body: 'Shorter.' });
});

it('writes out the call a button asks for before it is pressed', () => {
  render(<SurfaceView document={fixture('valid/form')} accepts={['call_tool']} />);
  expect(screen.getByTestId('surface-calls')).toHaveTextContent('create_event');
  expect(screen.getByTestId('surface-calls')).toHaveTextContent('2026-12-24T10:00');
});

it('opens an in-app path itself, even on a decided card', () => {
  render(<SurfaceView document={fixture('valid/artifact-preview')} locked />);
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(mockNavigate).toHaveBeenCalledWith('/artifacts/cards-two-ways');
});

it('switches tabs from the keyboard', () => {
  render(<SurfaceView document={fixture('valid/post-confirm')} />);
  const first = screen.getByRole('tab', { name: 'Feed and network' });
  fireEvent.keyDown(first, { key: 'ArrowRight' });
  expect(screen.getByRole('tab', { name: 'Photo app' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tabpanel')).toHaveTextContent('Ground floor, 114 m²');
});

it('embeds the cards the head already draws, from the results their references point at', () => {
  render(<SurfaceView document={fixture('valid/embedded-cards')} resolved={RESULTS} />);
  expect(screen.getByTestId('linear-card')).toBeInTheDocument();
  expect(screen.getByTestId('calendar-card')).toBeInTheDocument();
  expect(screen.getByTestId('stripe-card')).toBeInTheDocument();
});

it('draws the text fallback while a reference has no value', () => {
  render(<SurfaceView document={fixture('valid/embedded-cards')} />);
  expect(screen.getByTestId('surface-fallback')).toBeInTheDocument();
  expect(screen.queryByTestId('stripe-card')).not.toBeInTheDocument();
});

const one = (components: unknown[]) => ({
  fallback: 'x',
  messages: [{ version: '1.0', createSurface: { surfaceId: 's', components } }],
});

it('names a button by the words on it, never by another label', () => {
  render(
    <SurfaceView
      document={one([
        {
          id: 'root',
          component: 'Button',
          child: 't',
          action: { event: { name: 'open', context: { url: 'https://example.com/a' } } },
          '@accessibility': { label: 'Cancel' },
        },
        { id: 't', component: 'Text', text: 'Send [now](https://example.org)' },
      ])}
    />,
  );
  const button = screen.getByRole('button');
  expect(button).toHaveAccessibleName(/^Send .*\(example\.com\)$/);
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
});

it('names a button with no words by its label and keeps the host of its link', () => {
  render(
    <SurfaceView
      document={one([
        {
          id: 'root',
          component: 'Button',
          child: 'i',
          action: { event: { name: 'open', context: { url: 'https://example.com/a' } } },
          '@accessibility': { label: 'See the plan' },
        },
        { id: 'i', component: 'Divider' },
      ])}
    />,
  );
  expect(screen.getByRole('button')).toHaveAccessibleName('See the plan (example.com)');
});

it('draws only the first facts of a long list', () => {
  const facts = Array.from({ length: 80 }, (_, i) => ({ label: `l${i}`, value: `v${i}` }));
  render(<SurfaceView document={one([{ id: 'root', component: 'vera.Facts', facts }])} />);
  expect(screen.getAllByRole('definition')).toHaveLength(SURFACE_LIMITS.facts);
});

it('takes no typing that would draw past the budget', () => {
  const bound = { '@path': '/name' };
  const echoes = Array.from({ length: 10 }, () => 'echo');
  render(
    <SurfaceView
      document={one([
        { id: 'root', component: 'Column', children: ['field', ...echoes] },
        { id: 'field', component: 'TextField', label: 'Name', value: bound },
        { id: 'echo', component: 'Text', text: bound },
      ])}
    />,
  );
  const field = screen.getByRole('textbox');
  fireEvent.change(field, { target: { value: 'Sam' } });
  fireEvent.change(field, { target: { value: 'a'.repeat(6000) } });
  expect(field).toHaveValue('Sam');
});

it('says which button asks for which call', () => {
  const call = (id: string, tool: string) => ({
    id,
    component: 'Button',
    child: `${id}t`,
    action: { event: { name: 'call_tool', context: { tool, arguments: {} } } },
  });
  render(
    <SurfaceView
      accepts={['call_tool']}
      document={one([
        { id: 'root', component: 'Row', children: ['a', 'b'] },
        call('a', 'archive_thread'),
        call('b', 'delete_thread'),
        { id: 'at', component: 'Text', text: 'Keep it' },
        { id: 'bt', component: 'Text', text: 'Drop it' },
      ])}
    />,
  );
  expect(screen.getByRole('button', { name: 'Keep it' })).toHaveAccessibleDescription(
    /Keep it: archive_thread/,
  );
  expect(screen.getByRole('button', { name: 'Drop it' })).toHaveAccessibleDescription(
    /Drop it: delete_thread/,
  );
});
