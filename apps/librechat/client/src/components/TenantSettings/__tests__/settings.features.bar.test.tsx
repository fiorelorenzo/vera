import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import Features from '../areas/Features';
import type { AreaProps } from '../areas/types';
import { SaveBar } from '../SaveBar';
import { EMPTY_STAGED, stage } from '../ops';
import type { Staged } from '../ops';
import type { SchemaNode, SettingsState } from '../types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) => {
      const plural =
        typeof values?.count === 'number'
          ? strings[`${key}_${values.count === 1 ? 'one' : 'other'}`]
          : undefined;
      return (plural ?? strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      );
    },
  };
});
jest.mock('~/components/PageShell', () => ({ PAGE_FRAME: '' }));
jest.mock('../useHealth', () => ({ useHealth: () => ({ data: { enabled: false } }) }));
const mockInstantSave = jest.fn();
jest.mock('../useTenantSettings', () => ({
  useSaveChange: () => ({ mutate: mockInstantSave }),
  problemText: () => '',
}));

const node = (restart: string, extra: Record<string, unknown> = {}): SchemaNode =>
  ({
    type: 'boolean',
    'x-vera': { label: { en: 'x' }, group: 'features', restart },
    ...extra,
  }) as SchemaNode;
const schema: SchemaNode = {
  type: 'object',
  properties: {
    features: {
      type: 'object',
      properties: {
        browser: node('render'),
        memory: node('render'),
        initiative: node('live'),
        helper: node('render', {
          default: true,
          'x-vera': { label: { en: 'Browser helper' }, restart: 'render' },
        }),
      },
    },
    initiative: {
      type: 'object',
      properties: {
        every: node('live', {
          type: 'string',
          enum: ['30m', '1h', '3h', '1d'],
          default: '1h',
          'x-vera': { label: { en: 'How often' }, restart: 'live' },
        }),
      },
    },
    memory: {
      type: 'object',
      properties: {
        cleanup: {
          type: 'object',
          properties: {
            schedule: node('live', { type: 'string', enum: ['daily', 'weekly', 'off'] }),
          },
        },
      },
    },
  },
};
const state = {
  revision: 'r1',
  config: { features: { browser: false, memory: true }, memory: { cleanup: { schedule: 'off' } } },
  credentials: [],
  jobs: [],
  capabilities: ['settings.read', 'settings.write'],
} as unknown as SettingsState;

/** The real Features area and the real bar, joined the way the shell joins them: the area stages, the bar says what saving will do. */
function Shell() {
  const [staged, setStaged] = React.useState<Staged>(EMPTY_STAGED);
  const props = {
    schema,
    state,
    staged,
    lang: 'en',
    canWrite: true,
    catalog: { servers: {}, own: {} },
    onChange: (p: Array<string | number>, v: unknown) =>
      setStaged((s) => stage(s, state.config, p, v)),
    onFile: setStaged,
    onJob: jest.fn(),
  } as unknown as AreaProps;
  return (
    <>
      <Features {...props} />
      {Object.keys(staged.edits).length > 0 ? (
        <SaveBar
          staged={staged}
          config={state.config}
          schema={schema}
          lang="en"
          backup={undefined}
          canWrite
          blocked={false}
          saving={false}
          error={null}
          reviewing={false}
          onReview={jest.fn()}
          note=""
          onNote={jest.fn()}
          onSave={jest.fn()}
          onDiscard={jest.fn()}
        />
      ) : null}
    </>
  );
}

beforeEach(() => mockInstantSave.mockReset());

describe('a feature switch that restarts the assistant', () => {
  it('waits in the bar, which says so and offers "Save and restart", and never saves at once', () => {
    render(<Shell />);
    fireEvent.click(screen.getByRole('switch', { name: 'Use a web browser' }));
    expect(mockInstantSave).not.toHaveBeenCalled();
    expect(screen.getByTestId('save-bar-restart')).toHaveTextContent(
      'Saving restarts the assistant, which takes about three minutes.',
    );
    expect(screen.getByRole('button', { name: 'Save and restart' })).toBeInTheDocument();
  });

  it('keeps a plain Save, and says nothing restarts, for a field that applies on its next use', () => {
    render(<Shell />);
    fireEvent.click(screen.getByRole('radio', { name: 'Every week' }));
    expect(mockInstantSave).not.toHaveBeenCalled();
    expect(screen.getByTestId('save-bar-restart')).toHaveTextContent('Nothing restarts');
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save and restart' })).toBeNull();
  });
});

describe('the initiative switch', () => {
  it('offers how often the rounds run only while it is on, an hour to start, and restarts nothing', () => {
    render(<Shell />);
    expect(screen.queryByTestId('initiative-settings')).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'Initiative' }));
    expect(screen.getByRole('radio', { name: '1 hour' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: '3 hours' }));
    expect(screen.getByRole('radio', { name: '3 hours' })).toBeChecked();
    expect(screen.getByTestId('save-bar-restart')).toHaveTextContent('Nothing restarts');
    expect(screen.getByRole('switch', { name: 'Initiative' }).closest('li')).toContainElement(
      screen.getByTestId('initiative-settings'),
    );
  });
});

describe('a feature the file says nothing of', () => {
  it('is drawn as its default, and one press turns it off', () => {
    render(<Shell />);
    const helper = screen.getByRole('switch', { name: 'Browser helper' });
    expect(helper).toBeChecked();
    expect(screen.getByRole('switch', { name: /^Initiative/ })).not.toBeChecked();
    fireEvent.click(helper);
    expect(helper).not.toBeChecked();
    expect(screen.getByTestId('save-bar-restart')).toBeInTheDocument();
  });
});
