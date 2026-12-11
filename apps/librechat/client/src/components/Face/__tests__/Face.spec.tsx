import React from 'react';
import { render } from '@testing-library/react';
import '@testing-library/jest-dom';
import { Face, FACE_EXPRESSIONS } from '../index';
import type { FaceExpression, FacePalette } from '../index';

const PALETTE: FacePalette = {
  fg: '#1f2328',
  bg: '#eaeef2',
  ring: '#1f2328',
  dark: { fg: '#e6edf3', bg: '#2d333b', ring: '#e6edf3' },
};

/** What each expression switches on: the parts the design gives it (`docs/design/DECISIONS.md`, 2026-12-01, option A2). */
const SHOWS: Record<FaceExpression, { on: string[]; mouth: string; eyesAt: [string, string] }> = {
  idle: { on: ['eyes-open'], mouth: 'rest', eyesAt: ['0px', '0px'] },
  listening: { on: ['eyes-open'], mouth: 'rest', eyesAt: ['0px', '0px'] },
  thinking: { on: ['eyes-open'], mouth: 'rest', eyesAt: ['-2px', '-2.2px'] },
  working: { on: ['eyes-open', 'gear'], mouth: 'busy', eyesAt: ['0px', '2.4px'] },
  browsing: { on: ['eyes-open', 'panel'], mouth: 'busy', eyesAt: ['3.5px', '0px'] },
  waiting: { on: ['eyes-open', 'brows-raised'], mouth: 'rest', eyesAt: ['0px', '0px'] },
  done: { on: ['eyes-happy'], mouth: 'done', eyesAt: ['0px', '0px'] },
  sorry: { on: ['eyes-open', 'brows-worried'], mouth: 'sorry', eyesAt: ['-1.4px', '1.5px'] },
  asleep: { on: ['eyes-asleep', 'zz-1', 'zz-2'], mouth: 'asleep', eyesAt: ['0px', '0px'] },
};

const partsOn = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-part][data-on="true"]'))
    .map((node) => node.getAttribute('data-part') as string)
    .filter((name) => name !== 'mouth');

describe('Face', () => {
  it('has the nine expressions of the design and a spec for each', () => {
    expect([...FACE_EXPRESSIONS].sort()).toEqual(Object.keys(SHOWS).sort());
  });

  it.each(FACE_EXPRESSIONS as FaceExpression[])(
    '%s switches on its own parts and rests where its eyes look',
    (expression) => {
      const { container, getByTestId } = render(<Face expression={expression} palette={PALETTE} />);
      const face = getByTestId('face');
      const shows = SHOWS[expression];
      expect(face).toHaveAttribute('data-expression', expression);
      expect(partsOn(container).sort()).toEqual([...shows.on].sort());
      expect(container.querySelector('[data-part="mouth"]')).toHaveAttribute(
        'data-mouth',
        shows.mouth,
      );
      expect(face.style.getPropertyValue('--face-eyes-x')).toBe(shows.eyesAt[0]);
      expect(face.style.getPropertyValue('--face-eyes-y')).toBe(shows.eyesAt[1]);
    },
  );

  it('keeps every part in the drawing, so a change of expression is a transition and not a swap of elements', () => {
    const { container, rerender } = render(<Face expression="idle" palette={PALETTE} />);
    const before = container.querySelectorAll('[data-part]').length;
    const eyes = container.querySelector('[data-part="eyes-open"]');
    rerender(<Face expression="done" palette={PALETTE} />);
    expect(container.querySelectorAll('[data-part]').length).toBe(before);
    expect(container.querySelector('[data-part="eyes-open"]')).toBe(eyes);
    expect(eyes).toHaveAttribute('data-on', 'false');
    expect(eyes?.getAttribute('class')).toMatch(/motion-safe:duration-motion-enter/);
  });

  it('is painted from the palette it is given, light and dark, and from no colour of its own', () => {
    const { container, getByTestId } = render(<Face expression="working" palette={PALETTE} />);
    const style = getByTestId('face').style;
    expect(style.getPropertyValue('--face-fg')).toBe('#1f2328');
    expect(style.getPropertyValue('--face-bg')).toBe('#eaeef2');
    expect(style.getPropertyValue('--face-ring')).toBe('#1f2328');
    expect(style.getPropertyValue('--face-fg-dark')).toBe('#e6edf3');
    expect(style.getPropertyValue('--face-bg-dark')).toBe('#2d333b');
    expect(style.getPropertyValue('--face-ring-dark')).toBe('#e6edf3');
    // The drawing itself names no colour: every fill and stroke is the stylesheet's, which reads those properties.
    expect(container.querySelector('svg')?.innerHTML).not.toMatch(/#[0-9a-f]{6}|rgb\(/i);
    expect(container.querySelector('svg')?.getAttribute('fill')).toBeNull();
  });

  it("falls back to the app's neutral tokens when it is given no palette", () => {
    const { getByTestId } = render(<Face />);
    const style = getByTestId('face').style;
    for (const name of ['--face-fg', '--face-bg', '--face-ring', '--face-fg-dark']) {
      expect(style.getPropertyValue(name)).toBe('');
    }
  });

  it('is decoration unless it is given a name, and then an image with that name', () => {
    const decoration = render(<Face />);
    expect(decoration.getByTestId('face')).toHaveAttribute('aria-hidden', 'true');
    expect(decoration.queryByRole('img')).toBeNull();
    decoration.unmount();
    const named = render(<Face label="Assistant is thinking" expression="thinking" />);
    expect(named.getByRole('img', { name: 'Assistant is thinking' })).toBeInTheDocument();
  });

  it('draws the thinking mouth stroke by stroke only where motion is allowed, and a still thinking face does not', () => {
    const live = render(<Face expression="thinking" />);
    expect(live.container.querySelector('[data-part="mouth"]')?.getAttribute('class')).toContain(
      'motion-safe:animate-mark-draw',
    );
    live.unmount();
    const still = render(<Face expression="thinking" still />);
    expect(still.getByTestId('face')).toHaveAttribute('data-still', 'true');
    expect(
      still.container.querySelector('[data-part="mouth"]')?.getAttribute('class'),
    ).not.toContain('animate-mark-draw');
    still.unmount();
    const idle = render(<Face expression="idle" />);
    expect(
      idle.container.querySelector('[data-part="mouth"]')?.getAttribute('class'),
    ).not.toContain('animate-mark-draw');
  });

  it('is a disc where the head crops to a circle, with what stands beside it moved inside', () => {
    const square = render(<Face expression="working" />);
    expect(square.container.querySelector('rect.face-tile')).not.toBeNull();
    expect(square.container.querySelector('circle.face-tile')).toBeNull();
    square.unmount();
    const disc = render(<Face expression="working" shape="disc" />);
    const tile = disc.container.querySelector('circle.face-tile');
    expect(tile).toHaveAttribute('r', '29.25');
    expect(disc.getByTestId('face')).toHaveAttribute('data-shape', 'disc');
    expect(disc.container.querySelector('[data-part="gear"]')?.parentElement).toHaveAttribute(
      'transform',
      'translate(7.1 7.2) scale(0.8)',
    );
  });

  it('is sized by the pixel size it is given, so it can be asked at 24 pixels', () => {
    const { getByTestId } = render(<Face size={24} />);
    expect(getByTestId('face').style.width).toBe('24px');
    expect(getByTestId('face').style.height).toBe('24px');
  });
});
