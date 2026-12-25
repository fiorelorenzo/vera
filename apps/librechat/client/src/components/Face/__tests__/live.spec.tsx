import React, { Suspense } from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { liveFace } from '../live';

jest.mock('../LiveFace', () => {
  throw new Error('chunk not found');
});

const WorkingRow = liveFace<{ fallback: string }>(
  (module) => module.WorkingRow,
  ({ fallback }) => <>{fallback}</>,
);

describe('the live faces that do not load', () => {
  it('render what stands in their place', async () => {
    render(
      <Suspense>
        <WorkingRow fallback="dot" />
      </Suspense>,
    );
    expect(await screen.findByText('dot')).toBeInTheDocument();
  });
});
