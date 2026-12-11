/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { ArrivalProvider, Reveal } from '../Reveal';

const frames = () => {
  act(() => {
    jest.advanceTimersByTime(40);
  });
};

describe('Reveal', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('draws what was there when the message mounted at once, with no wrapper', () => {
    const { container } = render(
      <ArrivalProvider live>
        <Reveal testId="step">
          <p>{'ran'}</p>
        </Reveal>
      </ArrivalProvider>,
    );
    expect(screen.queryByTestId('step')).toBeNull();
    expect(container.innerHTML).toBe('<p>ran</p>');
  });

  it('grows in what arrives while the answer streams, reserving its place, and settles out of the layout', () => {
    const { rerender } = render(
      <ArrivalProvider live>
        <div />
      </ArrivalProvider>,
    );
    rerender(
      <ArrivalProvider live>
        <div />
        <Reveal testId="step">
          <p>{'ran'}</p>
        </Reveal>
      </ArrivalProvider>,
    );
    const step = screen.getByTestId('step');
    expect(step).toHaveClass('grid-rows-[0fr]', 'opacity-0');
    frames();
    expect(screen.getByTestId('step')).toHaveClass('grid-rows-[1fr]', 'opacity-100');
    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(screen.getByTestId('step')).toHaveClass('contents');
    /** Settling keeps the same element, so nothing inside remounts. */
    expect(screen.getByTestId('step')).toBe(step);
  });

  it('does not animate anything of a message that is no longer streaming', () => {
    const { rerender } = render(
      <ArrivalProvider live={false}>
        <div />
      </ArrivalProvider>,
    );
    rerender(
      <ArrivalProvider live={false}>
        <div />
        <Reveal testId="step">
          <p>{'ran'}</p>
        </Reveal>
      </ArrivalProvider>,
    );
    expect(screen.queryByTestId('step')).toBeNull();
  });

  it('is static under reduced motion', () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
    })) as unknown as typeof window.matchMedia;
    try {
      const { rerender } = render(
        <ArrivalProvider live>
          <div />
        </ArrivalProvider>,
      );
      rerender(
        <ArrivalProvider live>
          <div />
          <Reveal testId="step">
            <p>{'ran'}</p>
          </Reveal>
        </ArrivalProvider>,
      );
      expect(screen.queryByTestId('step')).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });

  it('moves a child with its parent instead of after it', () => {
    const { rerender } = render(
      <ArrivalProvider live>
        <div />
      </ArrivalProvider>,
    );
    rerender(
      <ArrivalProvider live>
        <div />
        <Reveal testId="group">
          <Reveal testId="row">
            <p>{'ran'}</p>
          </Reveal>
        </Reveal>
      </ArrivalProvider>,
    );
    expect(screen.getByTestId('group')).toBeInTheDocument();
    expect(screen.queryByTestId('row')).toBeNull();
  });

  it('does not blink a lone step that becomes a group with the next one, and grows in only the new row', () => {
    const { rerender } = render(
      <ArrivalProvider live>
        <div />
      </ArrivalProvider>,
    );
    rerender(
      <ArrivalProvider live>
        <Reveal key="lone" ids={['t1']} testId="lone">
          <p>{'first'}</p>
        </Reveal>
      </ArrivalProvider>,
    );
    frames();
    act(() => {
      jest.advanceTimersByTime(300);
    });
    rerender(
      <ArrivalProvider live>
        <Reveal key="group" ids={['t1', 't2']} testId="group">
          <Reveal ids={['t1']} testId="row-1">
            <p>{'first'}</p>
          </Reveal>
          <Reveal ids={['t2']} testId="row-2">
            <p>{'second'}</p>
          </Reveal>
        </Reveal>
      </ArrivalProvider>,
    );
    expect(screen.queryByTestId('group')).toBeNull();
    expect(screen.queryByTestId('row-1')).toBeNull();
    expect(screen.getByTestId('row-2')).toHaveClass('grid-rows-[0fr]');
  });

  it('folds away and says so when it leaves', () => {
    const onClosed = jest.fn();
    const { rerender } = render(
      <Reveal animate open onClosed={onClosed} testId="ask">
        <p>{'question'}</p>
      </Reveal>,
    );
    frames();
    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(screen.getByTestId('ask')).toHaveClass('contents');
    rerender(
      <Reveal animate open={false} onClosed={onClosed} testId="ask">
        <p>{'question'}</p>
      </Reveal>,
    );
    expect(onClosed).not.toHaveBeenCalled();
    frames();
    expect(screen.getByTestId('ask')).toHaveClass('grid-rows-[0fr]', 'ease-motion-exit');
    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(onClosed).toHaveBeenCalledTimes(1);
  });
});
