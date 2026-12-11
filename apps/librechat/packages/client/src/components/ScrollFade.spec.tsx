import '@testing-library/jest-dom';
import { act, fireEvent, render } from '@testing-library/react';
import { ScrollFade } from './ScrollFade';

/** jsdom lays nothing out, so the scroll metrics are stated. */
function setMetrics(
  el: HTMLElement,
  m: { scrollLeft: number; clientWidth: number; scrollWidth: number },
) {
  Object.defineProperty(el, 'scrollLeft', {
    configurable: true,
    value: m.scrollLeft,
    writable: true,
  });
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: m.clientWidth });
  Object.defineProperty(el, 'scrollWidth', { configurable: true, value: m.scrollWidth });
}

describe('ScrollFade', () => {
  beforeAll(() => {
    (window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    };
  });

  const mount = (metrics: Parameters<typeof setMetrics>[1]) => {
    const view = render(
      <ScrollFade data-testid="row">
        <span>one</span>
      </ScrollFade>,
    );
    const row = view.getByTestId('row');
    setMetrics(row, metrics);
    act(() => {
      fireEvent.scroll(row);
    });
    return row;
  };

  it('fades only the far edge while the row is at its start', () => {
    const row = mount({ scrollLeft: 0, clientWidth: 100, scrollWidth: 300 });
    expect(row.style.maskImage).toContain('currentColor 0, currentColor calc(100%');
    expect(row.style.maskImage).not.toContain('transparent 0');
  });

  it('fades both edges in the middle and only the near edge at the end', () => {
    const middle = mount({ scrollLeft: 50, clientWidth: 100, scrollWidth: 300 });
    expect(middle.style.maskImage).toContain('transparent 0');
    expect(middle.style.maskImage).toContain('transparent 100%');
    act(() => {
      setMetrics(middle, { scrollLeft: 200, clientWidth: 100, scrollWidth: 300 });
      fireEvent.scroll(middle);
    });
    expect(middle.style.maskImage).toContain('transparent 0');
    expect(middle.style.maskImage).not.toContain('transparent 100%');
  });

  it('draws no fade when everything fits', () => {
    const row = mount({ scrollLeft: 0, clientWidth: 300, scrollWidth: 300 });
    expect(row.style.maskImage).toBeFalsy();
  });
});
