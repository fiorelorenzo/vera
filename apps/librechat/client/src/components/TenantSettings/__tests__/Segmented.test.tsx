import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { render, screen } from '@testing-library/react';
import { Segmented } from '../Choices';

const options = [
  { value: 'a', label: 'All' },
  { value: 'b', label: 'Voices' },
  { value: 'c', label: 'Agents' },
];

/** jsdom has no layout: give the group's parent a width and every label a natural text width. */
function withLayout(room: number, text: number) {
  jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(room);
  jest.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(text);
}

describe('Segmented', () => {
  afterEach(() => jest.restoreAllMocks());

  it('is one joined row when the options fit, with a radio group and 44px segments', () => {
    withLayout(366, 60);
    render(<Segmented label="Filter" value="a" onChange={() => undefined} options={options} />);
    const group = screen.getByRole('radiogroup', { name: 'Filter' });
    expect(group).toHaveClass('flex-row');
    expect(group).not.toHaveClass('flex-col');
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(group.querySelector('span.min-h-11')).not.toBeNull();
  });

  it('stacks only when the labels cannot share one row', () => {
    withLayout(200, 120);
    render(<Segmented label="Filter" value="a" onChange={() => undefined} options={options} />);
    expect(screen.getByRole('radiogroup', { name: 'Filter' })).toHaveClass('flex-col');
  });
});
