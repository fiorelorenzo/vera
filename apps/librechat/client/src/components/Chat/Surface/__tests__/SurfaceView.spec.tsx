import React from 'react';
import fs from 'fs';
import path from 'path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SURFACE_CATALOG } from 'librechat-data-provider';
import { SURFACE_RENDERERS } from '../renderers';
import SurfaceView from '../SurfaceView';

const mockNavigate = jest.fn();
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

it.each(names('valid'))('draws %s with no element that loads a remote address', (name) => {
  const { container } = render(<SurfaceView document={fixture(name)} />);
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

it('embeds the cards the head already draws', () => {
  render(<SurfaceView document={fixture('valid/embedded-cards')} />);
  expect(screen.getByTestId('linear-card')).toBeInTheDocument();
  expect(screen.getByTestId('calendar-card')).toBeInTheDocument();
  expect(screen.getByTestId('stripe-card')).toBeInTheDocument();
});
