/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render } from '@testing-library/react';
import CardMotion from '../Motion';
import type { CardState } from '../state';

const animate = jest.fn(() => ({ cancel: jest.fn() }));
let height = 120;

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: () => height,
  });
  HTMLElement.prototype.animate = animate as unknown as typeof HTMLElement.prototype.animate;
});

const reduceMotion = (reduce: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches: reduce && query.includes('reduce'),
  })) as typeof window.matchMedia;
};

beforeEach(() => {
  height = 120;
  animate.mockClear();
  reduceMotion(false);
});

const card = (state: CardState, arrive = false) => (
  <CardMotion state={state} arrive={arrive}>
    {state}
  </CardMotion>
);

test('glides from the height it had to the height of its new state, and marks itself changed', () => {
  const { container, rerender } = render(card('waiting'));
  expect(animate).not.toHaveBeenCalled();
  expect(container.firstChild).not.toHaveAttribute('data-changed');

  height = 40;
  rerender(card('done'));

  expect(animate).toHaveBeenCalledWith(
    [
      { height: '120px', overflow: 'hidden' },
      { height: '40px', overflow: 'hidden' },
    ],
    expect.objectContaining({ duration: 200 }),
  );
  expect(container.firstChild).toHaveAttribute('data-changed');
});

test('grows in from nothing only when asked to arrive', () => {
  render(card('waiting', true));
  expect(animate).toHaveBeenCalledWith(
    [expect.objectContaining({ height: '0px' }), expect.objectContaining({ height: '120px' })],
    expect.anything(),
  );
});

test('keeps still under reduced motion', () => {
  reduceMotion(true);
  const { rerender } = render(card('waiting', true));
  height = 40;
  rerender(card('declined', true));
  expect(animate).not.toHaveBeenCalled();
});
