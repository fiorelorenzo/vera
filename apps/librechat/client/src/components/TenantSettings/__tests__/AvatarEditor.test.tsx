import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { AvatarEditor } from '../AvatarEditor';
import { Segmented } from '../Choices';
import { EMPTY_STAGED, stage, stageImage, unstageImage } from '../ops';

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

// A stored logo is fetched through the service; here the service has one for `brand/logos/acme.svg` only.
const STORED = 'data:image/svg+xml;base64,PHN2Zy8+';
jest.mock('../useTenantSettings', () => ({
  useSettingsImage: (path: string | undefined) => (path === 'brand/logos/acme.svg' ? STORED : null),
}));

const palette = {
  acme: {
    fg: '#2c1d71',
    bg: '#eae5ff',
    ring: '#2c1d71',
    dark: { fg: '#ffffff', bg: '#2c1d71', ring: '#ffffff' },
  },
  'harbor-blue': { fg: '#011936', bg: '#fff8c5', ring: '#011936' },
};
const config = (avatar: Record<string, string>) => ({
  brand: { palette },
  voices: [{ id: 'acme', label: 'Acme', avatar }],
});

const setup = (
  avatar: Record<string, string>,
  over: Partial<React.ComponentProps<typeof AvatarEditor>> = {},
) => {
  const onChange = jest.fn();
  const onFile = jest.fn();
  const utils = render(
    <AvatarEditor
      index={0}
      voiceId="acme"
      voiceName="Acme"
      config={config(avatar)}
      staged={EMPTY_STAGED}
      canWrite
      onChange={onChange}
      onFile={onFile}
      {...over}
    />,
  );
  return { onChange, onFile, ...utils };
};

describe('AvatarEditor', () => {
  it("shows the voice's own logo in the preview, from the stored file, and names colours in words", () => {
    const { container } = setup({ kind: 'logo', logo: 'brand/logos/acme.svg', hue: 'acme' });
    expect(container.querySelector('img')?.getAttribute('src')).toBe(STORED);
    const hues = screen.getByRole('radiogroup', { name: 'Colour' });
    expect(within(hues).getByLabelText('Acme')).toBeTruthy();
    expect(within(hues).getByLabelText('Harbor Blue')).toBeTruthy();
    expect(within(hues).queryByText('harbor-blue')).toBeNull();
    expect(screen.getByText('Image in use: acme.svg')).toBeTruthy();
  });

  it('previews an image chosen but not saved from the page, not from the service', () => {
    const staged = stageImage(EMPTY_STAGED, 'brand/avatars/acme.png', {
      base64: 'AAAA',
      dataUrl: 'data:image/png;base64,AAAA',
    });
    const { container } = setup(
      { kind: 'logo', logo: 'brand/avatars/acme.png', hue: 'acme' },
      { staged },
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(
      screen.getByText('New image: acme.png. It is saved with your other changes.'),
    ).toBeTruthy();
  });

  it('draws an SVG logo only through an image element, never as markup of the tenant', () => {
    const { container } = setup({ kind: 'logo', logo: 'brand/logos/acme.svg', hue: 'acme' });
    expect(container.querySelector('svg image, svg script, foreignObject')).toBeNull();
    expect(container.querySelectorAll('img').length).toBeGreaterThan(0);
  });

  it('changes the kind to a drawn mark or the initial, keeping the colour', () => {
    const { onChange } = setup({ kind: 'initial', hue: 'acme' });
    fireEvent.click(screen.getByLabelText(/Drawn mark/));
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'avatar'], {
      kind: 'glyph',
      glyph: 'check',
      hue: 'acme',
    });
  });

  it('changes a drawn mark to the initial', () => {
    const { onChange } = setup({ kind: 'glyph', glyph: 'check', hue: 'acme' });
    fireEvent.click(screen.getByRole('radio', { name: /Initial/ }));
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'avatar'], {
      kind: 'initial',
      hue: 'acme',
    });
  });

  it('stages no logo kind until an image exists: choosing it with none only asks for one', () => {
    const { onChange } = setup({ kind: 'initial', hue: 'acme' });
    fireEvent.click(screen.getByLabelText(/Logo or image/));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText('No image yet. Choose one to use it as the picture.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choose an image' })).toBeTruthy();
  });

  it('goes back to the image the voice already has when its logo kind is chosen again', () => {
    const { onChange, rerender } = setup({
      kind: 'logo',
      logo: 'brand/logos/acme.svg',
      hue: 'acme',
    });
    const edited = stage(EMPTY_STAGED, config({}), ['voices', 0, 'avatar'], {
      kind: 'initial',
      hue: 'acme',
    });
    rerender(
      <AvatarEditor
        index={0}
        voiceId="acme"
        voiceName="Acme"
        config={config({ kind: 'logo', logo: 'brand/logos/acme.svg', hue: 'acme' })}
        staged={edited}
        canWrite
        onChange={onChange}
        onFile={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByLabelText(/Logo or image/));
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'avatar'], {
      kind: 'logo',
      logo: 'brand/logos/acme.svg',
      hue: 'acme',
    });
  });

  it('takes a chosen image back out when the voice stops using it, so an image nothing uses is never sent', () => {
    const staged = stageImage(EMPTY_STAGED, 'brand/avatars/acme.png', {
      base64: 'AAAA',
      dataUrl: 'data:image/png;base64,AAAA',
    });
    const { onFile } = setup(
      { kind: 'logo', logo: 'brand/avatars/acme.png', hue: 'acme' },
      { staged },
    );
    fireEvent.click(screen.getByLabelText(/Drawn mark/));
    expect(onFile).toHaveBeenCalledTimes(1);
    expect(Object.keys(onFile.mock.calls[0][0](staged).images)).toEqual([]);
    expect(unstageImage(staged, 'brand/avatars/other.png')).toEqual(staged);
  });

  it('changes the colour only, by its name', () => {
    const { onChange } = setup({ kind: 'glyph', glyph: 'check', hue: 'acme' });
    fireEvent.click(screen.getByLabelText('Harbor Blue'));
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'avatar'], {
      kind: 'glyph',
      glyph: 'check',
      hue: 'harbor-blue',
    });
  });

  it('is read only without settings.write', () => {
    setup({ kind: 'glyph', glyph: 'check', hue: 'acme' }, { canWrite: false });
    for (const radio of screen.getAllByRole('radio') as HTMLInputElement[]) {
      expect(radio.disabled).toBe(true);
    }
  });
});

describe('Segmented', () => {
  it('is a radio group of plain words: one selected, a click chooses, a disabled one does not', () => {
    const onChange = jest.fn();
    const options = [
      { value: 'en', label: 'English' },
      { value: 'it', label: 'Italian' },
    ];
    const { rerender } = render(
      <Segmented label="Opens in" options={options} value="en" onChange={onChange} />,
    );
    expect((screen.getByLabelText('English') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByLabelText('Italian'));
    expect(onChange).toHaveBeenCalledWith('it');
    rerender(
      <Segmented label="Opens in" options={options} value="en" onChange={onChange} disabled />,
    );
    expect((screen.getByLabelText('Italian') as HTMLInputElement).disabled).toBe(true);
    expect(document.querySelector('select')).toBeNull();
  });

  it('has nothing chosen for a voice that wears a face, until a mark is picked', () => {
    const { onChange } = setup({ kind: 'character', character: 'owl' });
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'Colour' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Initial/ }));
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'avatar'], {
      kind: 'initial',
      hue: 'acme',
    });
  });
});
