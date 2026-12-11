import React from 'react';
import { act, render } from '@testing-library/react';
import { LOADING_LATE_MS, LoadingWaitProvider } from '~/components/Loading';
import { AreaLoading } from '../ui';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

/** The Settings shell waits for its state, then the area it mounts waits for its own query: one wait, two loaders. */
function Page({ area }: { area: boolean }) {
  return (
    <LoadingWaitProvider>
      {area ? (
        <section>
          <AreaLoading />
        </section>
      ) : (
        <AreaLoading />
      )}
    </LoadingWaitProvider>
  );
}

describe('the shell hands its loader to the area', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('does not restart the mark and does not blink the late line away', () => {
    const { container, rerender } = render(<Page area={false} />);
    act(() => {
      jest.advanceTimersByTime(LOADING_LATE_MS + 200);
    });
    const line = () => container.querySelector('[data-testid=loading-line]') as HTMLElement;
    expect(line().getAttribute('data-late')).toBe('true');

    rerender(<Page area />);
    expect(container.querySelectorAll('[role=status][aria-busy=true]')).toHaveLength(1);
    expect(line().getAttribute('data-late')).toBe('true');
    expect(
      (container.querySelector('[role=status]') as HTMLElement).style.getPropertyValue(
        '--mark-phase',
      ),
    ).toBe(`-${LOADING_LATE_MS + 200}ms`);
  });
});
