import React from 'react';
import { render } from '@testing-library/react';
import { MarkGlyph } from '~/components/MarkGlyph';
import Spinner from '../Spinner';

const mark = (container: HTMLElement) => container.querySelector('svg.spinner') as SVGSVGElement;

describe('Spinner', () => {
  it('draws the brand mark, a single check stroke, and nothing else', () => {
    const { container } = render(<Spinner />);
    const svg = mark(container);

    expect(svg).not.toBeNull();
    expect(svg.getAttribute('viewBox')).toBe('12 10 40 40');
    expect(svg.querySelectorAll('path')).toHaveLength(1);
    expect(svg.querySelectorAll('circle')).toHaveLength(0);
  });

  it('draws the very path of MarkGlyph, the one source of the mark', () => {
    const glyph = render(<MarkGlyph />).container.querySelector('path');
    const { container } = render(<Spinner />);

    expect(mark(container).querySelector('path')?.getAttribute('d')).toBe(glyph?.getAttribute('d'));
  });

  it('animates by drawing the stroke, only when motion is allowed, and never rotates', () => {
    const { container } = render(<Spinner />);
    const svg = mark(container);
    const path = svg.querySelector('path') as SVGPathElement;

    expect(path.getAttribute('class')).toBe('motion-safe:animate-mark-draw');
    expect(path.getAttribute('pathLength')).toBe('1');
    expect(svg.getAttribute('class')).not.toMatch(/animate-spin|rotate/);
  });

  it('is hidden from assistive tech, since the control around it carries the label', () => {
    const { container } = render(<Spinner />);
    const svg = mark(container);

    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('focusable')).toBe('false');
  });

  it('is 20px by default and takes a numeric size', () => {
    const { container, rerender } = render(<Spinner />);
    expect(mark(container).getAttribute('width')).toBe('20');
    expect(mark(container).getAttribute('height')).toBe('20');

    rerender(<Spinner size={32} />);
    expect(mark(container).getAttribute('width')).toBe('32');
  });

  it('follows the surrounding ink unless a tone or colour pins it', () => {
    const { container, rerender } = render(<Spinner />);
    expect(mark(container).getAttribute('class')).not.toMatch(/text-text-/);

    rerender(<Spinner tone="secondary" />);
    expect(mark(container).getAttribute('class')).toContain('text-text-secondary');

    rerender(<Spinner color="rgb(1, 2, 3)" />);
    expect(mark(container).style.color).toBe('rgb(1, 2, 3)');
  });

  it('keeps the caller classes and the spinner marker together', () => {
    const { container } = render(<Spinner className="m-2 size-4" />);
    const cls = mark(container).getAttribute('class') ?? '';

    expect(cls).toContain('size-4');
    expect(cls).toContain('m-2');
    expect(cls.split(' ')).toContain('spinner');
  });
});
