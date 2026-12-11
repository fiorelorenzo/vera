import React from 'react';
import { render, waitFor } from '@testing-library/react';
import { motion } from 'framer-motion';
import ReducedMotion from '../ReducedMotion';

/** framer reads the preference once per page, so this file asks for `reduce` and nothing else. */
function mockReduce() {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('prefers-reduced-motion'),
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    addListener: jest.fn(),
    removeListener: jest.fn(),
    onchange: null,
    dispatchEvent: jest.fn(),
  })) as unknown as typeof window.matchMedia;
}

const slide = (
  <ReducedMotion>
    <motion.div
      data-testid="slide"
      initial={{ x: 0 }}
      animate={{ x: 120 }}
      transition={{ duration: 30 }}
    />
  </ReducedMotion>
);

describe('ReducedMotion', () => {
  it('stops a framer transform animation under prefers-reduced-motion: it lands at once', async () => {
    mockReduce();
    const { getByTestId } = render(slide);
    // The animation is declared to last 30 seconds: only a stood-down animation is at its end now.
    await waitFor(() => expect(getByTestId('slide').style.transform).toContain('120px'));
  });
});
