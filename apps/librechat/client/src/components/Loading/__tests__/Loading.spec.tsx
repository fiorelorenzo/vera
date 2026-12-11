import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { InlineMark, Loading, LOADING_LATE_MS, LoadingWaitProvider } from '../index';

describe('Loading', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('is a busy status that already carries its words, and shows them once the wait has lasted', () => {
    render(<Loading label="Loading the ledger" />);
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-busy')).toBe('true');
    expect(status.textContent).toBe('Loading the ledger');
    const line = screen.getByTestId('loading-line');
    expect(line.getAttribute('data-late')).toBe('false');
    expect(line.className).toContain('opacity-0');

    act(() => {
      jest.advanceTimersByTime(LOADING_LATE_MS - 1);
    });
    expect(line.getAttribute('data-late')).toBe('false');
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(line.getAttribute('data-late')).toBe('true');
    expect(line.className).toContain('opacity-100');
  });

  it('is the mark alone: one svg and one line, no skeleton, no spinner, no pulse', () => {
    const { container } = render(<Loading label="Loading" />);
    expect(container.querySelectorAll('svg')).toHaveLength(1);
    expect(container.querySelectorAll('p')).toHaveLength(1);
    expect(container.innerHTML).not.toMatch(/animate-pulse|animate-spin/);
  });

  it('draws the mark only where motion is allowed, and every mark it draws is hidden from a screen reader', () => {
    const { container } = render(
      <>
        <Loading label="Loading" />
        <InlineMark />
      </>,
    );
    const svgs = container.querySelectorAll('svg');
    expect(svgs).toHaveLength(2);
    svgs.forEach((svg) => expect(svg.getAttribute('aria-hidden')).toBe('true'));
    container.querySelectorAll('path').forEach((path) => {
      const tokens = (path.getAttribute('class') ?? '').split(/\s+/);
      expect(tokens).toContain('motion-safe:animate-mark-draw');
      expect(tokens).not.toContain('animate-mark-draw');
      // Under a reduced-motion preference the stroke is simply whole: nothing is offset.
      expect(path.getAttribute('stroke-dashoffset')).toBe('0');
    });
  });

  it('stops its timer when it unmounts before the wait is over', () => {
    const { unmount } = render(<Loading label="Loading" />);
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  describe('a loader that follows another in the same place', () => {
    const phaseOf = (container: HTMLElement) =>
      (container.querySelector('[role=status]') as HTMLElement).style.getPropertyValue(
        '--mark-phase',
      );

    /** A real remount: the two loaders sit under different parents, so React unmounts one and mounts the other. */
    function Handoff({ second }: { second: boolean }) {
      return (
        <LoadingWaitProvider>
          {second ? (
            <section>
              <Loading label="Area" />
            </section>
          ) : (
            <Loading label="Shell" />
          )}
        </LoadingWaitProvider>
      );
    }

    it('keeps the mark phase and shows the late line at once when the wait has already lasted', () => {
      const { container, rerender } = render(<Handoff second={false} />);
      act(() => {
        jest.advanceTimersByTime(LOADING_LATE_MS + 400);
      });
      rerender(<Handoff second />);
      expect(screen.getByTestId('loading-line').textContent).toBe('Area');
      expect(screen.getByTestId('loading-line').getAttribute('data-late')).toBe('true');
      expect(phaseOf(container)).toBe(`-${LOADING_LATE_MS + 400}ms`);
    });

    it('continues one that mounts right after the first left, and starts over after a pause', () => {
      const view = render(
        <LoadingWaitProvider>
          <Loading label="Shell" />
        </LoadingWaitProvider>,
      );
      act(() => {
        jest.advanceTimersByTime(600);
      });
      // The provider stays mounted; the first loader goes and, a moment later, another comes.
      view.rerender(<LoadingWaitProvider>{null}</LoadingWaitProvider>);
      act(() => {
        jest.advanceTimersByTime(50);
      });
      view.rerender(
        <LoadingWaitProvider>
          <Loading label="Area" />
        </LoadingWaitProvider>,
      );
      expect(phaseOf(view.container)).toBe('-650ms');
      view.rerender(<LoadingWaitProvider>{null}</LoadingWaitProvider>);
      act(() => {
        jest.advanceTimersByTime(5000);
      });
      view.rerender(
        <LoadingWaitProvider>
          <Loading label="Later" />
        </LoadingWaitProvider>,
      );
      expect(phaseOf(view.container)).toBe('-0ms');
      expect(screen.getByTestId('loading-line').getAttribute('data-late')).toBe('false');
    });

    it('is not shared with a loader outside a provider: that one always starts fresh', () => {
      const shell = render(
        <LoadingWaitProvider>
          <Loading label="Shell" />
        </LoadingWaitProvider>,
      );
      act(() => {
        jest.advanceTimersByTime(LOADING_LATE_MS + 400);
      });
      const stranger = render(<Loading label="Elsewhere" />);
      expect(phaseOf(stranger.container)).toBe('-0ms');
      expect(
        stranger.container.querySelector('[data-testid=loading-line]')?.getAttribute('data-late'),
      ).toBe('false');
      shell.unmount();
    });
  });

  it('never moves the mark while it waits: the phase is set once, not on every render', () => {
    const { container, rerender } = render(<Loading label="Loading" />);
    const phase = () =>
      (container.querySelector('[role=status]') as HTMLElement).style.getPropertyValue(
        '--mark-phase',
      );
    const first = phase();
    act(() => {
      jest.advanceTimersByTime(LOADING_LATE_MS + 300);
    });
    rerender(<Loading label="Loading again" />);
    expect(phase()).toBe(first);
  });
});
