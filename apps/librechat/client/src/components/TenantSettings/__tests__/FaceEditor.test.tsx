import React, { useState } from 'react';
import type * as ReactModule from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { buildRequest, EMPTY_STAGED, stage, stageImage } from '../ops';
import type { Staged } from '../ops';
import type { AreaProps } from '../areas/types';
import { FaceEditor } from '../voices/FaceEditor';

jest.mock('~/hooks/Config/useFirstAgentName', () => ({
  __esModule: true,
  default: () => 'Vera',
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

/* The drawing needs a canvas: here a face is what it was asked to draw. */
jest.mock('~/components/Face', () => {
  const { forwardRef } = jest.requireActual<typeof ReactModule>('react');
  return {
    Face: forwardRef(function Face(
      {
        look,
        faceStyle,
        expression,
        still,
      }: {
        look: Record<string, unknown>;
        faceStyle?: string;
        expression?: string;
        still?: boolean;
      },
      _ref,
    ) {
      return (
        <span
          data-testid="face"
          data-look={JSON.stringify(look)}
          data-style={faceStyle}
          data-expression={expression ?? 'idle'}
          data-still={still === true}
        />
      );
    }),
  };
});

/* Only `owl` and `livia` come with glasses in this stand-in for the drawing. */
jest.mock('~/components/Face/loadRig', () => {
  const rig = { wearsGlasses: (character: string) => ['owl', 'livia'].includes(character) };
  return { loadedRig: () => rig, loadRig: () => Promise.resolve(rig) };
});

jest.mock('../useTenantSettings', () => ({ useSettingsImage: () => null }));

const palette = {
  homebase: {
    fg: '#2c1d71',
    bg: '#eae5ff',
    ring: '#2c1d71',
    dark: { fg: '#ffffff', bg: '#2c1d71', ring: '#ffffff' },
  },
};

const configOf = (avatars: Array<Record<string, unknown>>, more: Record<string, unknown> = {}) => ({
  brand: { palette },
  voices: avatars.map((avatar, i) => ({
    id: `voice-${i}`,
    label: `Voice ${i}`,
    softDefault: i === 0,
    avatar,
  })),
  ...more,
});

const initial = { kind: 'initial', hue: 'homebase' };

function Harness({
  config,
  index,
  canWrite,
  start,
}: {
  config: Record<string, any>;
  index: number;
  canWrite: boolean;
  start: Staged;
}) {
  const [staged, setStaged] = useState(start);
  const p = {
    state: { config },
    staged,
    canWrite,
    onChange: (path: Array<string | number>, value: unknown) =>
      setStaged((s) => stage(s, config, path, value)),
    onFile: setStaged,
  } as unknown as AreaProps;
  return (
    <>
      <FaceEditor index={index} voiceName="Aria" p={p} />
      {/* What Save would send. */}
      <output data-testid="sent">{JSON.stringify(buildRequest(staged, 'r1'))}</output>
    </>
  );
}

function setup(
  config: Record<string, any>,
  {
    index = 0,
    canWrite = true,
    start = EMPTY_STAGED,
  }: { index?: number; canWrite?: boolean; start?: Staged } = {},
) {
  render(<Harness config={config} index={index} canWrite={canWrite} start={start} />);
}

const sent = () => JSON.parse(screen.getByTestId('sent').textContent ?? '{}');
const group = (name: string) => screen.getByRole('radiogroup', { name });
const radio = (groupName: string, name: string) =>
  within(group(groupName)).getByRole('radio', { name });
const offered = (groupName: string) =>
  within(group(groupName))
    .getAllByRole('radio')
    .map((input) => (input as HTMLInputElement).value);
/** The preview's big face: the only one that moves. */
const preview = () =>
  screen.getAllByTestId('face').filter((face) => face.getAttribute('data-still') === 'false');
const look = (element: Element) => JSON.parse(element.getAttribute('data-look') ?? '{}');
const avatarOp = (index: number, value: Record<string, unknown>) => ({
  op: 'set',
  path: ['voices', index, 'avatar'],
  value,
});

describe('the main voice', () => {
  it('is offered only the women, with no other group, and wears bob until one is chosen', () => {
    setup(configOf([initial, initial]));
    expect(screen.queryByRole('radiogroup', { name: 'Kind of face' })).toBeNull();
    expect(offered('Face')).toHaveLength(27);
    expect(offered('Face')).not.toContain('teo');
    expect(offered('Face')).not.toContain('fox');
    expect(radio('Face', 'Classic')).toBeChecked();
    expect(sent().ops).toEqual([]);

    fireEvent.click(radio('Face', 'Nora'));
    expect(sent().ops).toEqual([avatarOp(0, { kind: 'character', character: 'nora' })]);
    expect(look(preview()[0])).toEqual({ character: 'nora' });
  });

  it('warns that it cannot be saved when a voice made the main one wears a creature', () => {
    const config = configOf([initial, { kind: 'character', character: 'fox' }]);
    const start = stage(
      stage(EMPTY_STAGED, config, ['voices', 0, 'softDefault'], false),
      config,
      ['voices', 1, 'softDefault'],
      true,
    );
    setup(config, { index: 1, start });
    expect(screen.getByRole('alert')).toHaveTextContent("takes only a woman's face");
    expect(offered('Face')).not.toContain('fox');
  });
});

describe('any other voice', () => {
  it('takes a woman, a man, a creature or keeps its mark', () => {
    setup(configOf([initial, initial]), { index: 1 });
    expect(offered('Kind of face')).toEqual(['women', 'men', 'creatures', 'logo']);
    /* Its own mark is what it wears now: browsing a group changes nothing. */
    expect(radio('Kind of face', 'Logo')).toBeChecked();
    expect(screen.queryByRole('radiogroup', { name: 'Face' })).toBeNull();
    fireEvent.click(radio('Kind of face', 'Creatures'));
    expect(offered('Face')).toHaveLength(24);
    expect(sent().ops).toEqual([]);

    fireEvent.click(radio('Face', 'Owl'));
    expect(sent().ops).toEqual([avatarOp(1, { kind: 'character', character: 'owl' })]);

    fireEvent.click(radio('Kind of face', 'Logo'));
    expect(within(group('What it shows')).queryByRole('radio', { checked: true })).toBeNull();
    fireEvent.click(within(group('What it shows')).getByRole('radio', { name: /Drawn mark/ }));
    expect(sent().ops).toEqual([avatarOp(1, { kind: 'glyph', glyph: 'check', hue: 'homebase' })]);
  });

  it('drops a picture chosen and not saved when it is given a face instead', () => {
    const config = configOf([initial, initial]);
    const file = 'brand/avatars/voice-1.png';
    const start = stage(
      stageImage(EMPTY_STAGED, file, { base64: 'AAAA', dataUrl: 'data:image/png;base64,AAAA' }),
      config,
      ['voices', 1, 'avatar'],
      { kind: 'logo', logo: file, hue: 'homebase' },
    );
    setup(config, { index: 1, start });
    fireEvent.click(radio('Kind of face', 'Men'));
    fireEvent.click(radio('Face', 'Teo'));
    expect(sent().files).toEqual([]);
  });
});

describe('colour, accessories and glasses', () => {
  const config = () => configOf([initial, { kind: 'character', character: 'owl' }]);

  it('says only what differs from the character as it is drawn', () => {
    setup(config(), { index: 1 });
    const glasses = () => screen.getByRole('checkbox', { name: 'Glasses' });
    expect(glasses()).toBeChecked();
    expect(radio('Colour', 'Its own')).toBeChecked();
    expect(radio('Accessories', 'Its own')).toBeChecked();

    fireEvent.click(radio('Colour', 'Plum'));
    fireEvent.click(radio('Accessories', 'None'));
    fireEvent.click(glasses());
    expect(sent().ops).toEqual([
      avatarOp(1, {
        kind: 'character',
        character: 'owl',
        color: 'plum',
        accessory: 'none',
        glasses: false,
      }),
    ]);

    fireEvent.click(glasses());
    fireEvent.click(radio('Colour', 'Its own'));
    fireEvent.click(radio('Accessories', 'Its own'));
    expect(sent().ops).toEqual([]);
  });

  it('starts from the new character when the face changes', () => {
    setup(config(), { index: 1 });
    fireEvent.click(radio('Colour', 'Blue'));
    fireEvent.click(radio('Face', 'Cat'));
    expect(sent().ops).toEqual([avatarOp(1, { kind: 'character', character: 'cat' })]);
  });
});

describe('the drawing style and the preview', () => {
  it('stages one style for all the voices, and choosing the one in use is no change', () => {
    setup(configOf([initial]));
    const style = 'Drawing style, for all agents';
    fireEvent.click(radio(style, 'Comic'));
    expect(sent().ops).toEqual([{ op: 'set', path: ['brand', 'faceStyle'], value: 'ink' }]);
    expect(screen.getAllByTestId('face').every((f) => f.getAttribute('data-style') === 'ink')).toBe(
      true,
    );
    fireEvent.click(radio(style, 'Flat'));
    expect(sent().ops).toEqual([]);
  });

  it('moves only the big face, which is tried in each state, and shows it still where it will stand', () => {
    setup(configOf([initial]));
    expect(preview()).toHaveLength(1);
    fireEvent.click(radio('Try it in a state', 'Calendar'));
    expect(preview()[0]).toHaveAttribute('data-expression', 'calendar');
    const sidebar = within(screen.getByTestId('face-in-sidebar')).getByTestId('face');
    expect(sidebar).toHaveAttribute('data-expression', 'working');
    expect(sidebar).toHaveAttribute('data-still', 'true');
    expect(within(screen.getByTestId('face-in-answer')).getByTestId('face')).toHaveAttribute(
      'data-still',
      'true',
    );
    expect(sent().ops).toEqual([]);
  });
});

it('is read only without the right to write settings, and can still be looked at', () => {
  setup(configOf([initial, { kind: 'character', character: 'owl' }]), {
    index: 1,
    canWrite: false,
  });
  for (const name of ['Face', 'Colour', 'Accessories', 'Drawing style, for all agents']) {
    for (const input of within(group(name)).getAllByRole('radio')) {
      expect(input).toBeDisabled();
    }
  }
  expect(screen.getByRole('checkbox', { name: 'Glasses' })).toBeDisabled();
  expect(radio('Kind of face', 'Women')).toBeEnabled();
  expect(radio('Try it in a state', 'Done')).toBeEnabled();
});
