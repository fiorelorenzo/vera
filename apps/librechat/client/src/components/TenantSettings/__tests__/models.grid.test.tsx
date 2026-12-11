import React from 'react';
import { render, screen } from '@testing-library/react';
import { COLUMNS, Cell } from '../models/Grid';

describe('the gridded tables of the Models and accounts area', () => {
  it.each(Object.entries(COLUMNS))(
    'gives the %s table a fixed actions track, so every row puts its columns at the same x',
    (_name, template) => {
      // Each row is a grid of its own: an `auto` track measured its row's buttons (one on a model that is on, two on one that is off)
      // and moved every column beside it. A track may be fixed, or a floor with a share of the row (`minmax(11rem,2fr)`): both depend on
      // the row's width only, never on what is inside it. The tables of Connectors and Browsers take the second so that, on a tablet,
      // the buttons wrap under each other before the name is squeezed.
      const tracks = template.replace('md:grid-cols-[', '').replace(/\]$/, '').split('_');
      expect(tracks.filter((track) => /auto|content/.test(track))).toEqual([]);
      expect(tracks[tracks.length - 1]).toMatch(
        /^(\d+(\.\d+)?rem|minmax\(\d+(\.\d+)?rem,\d+(\.\d+)?fr\))$/,
      );
    },
  );

  it('right-aligns the buttons of an actions cell in one group', () => {
    render(
      <div>
        <Cell actions>
          <button type="button">{'Manage'}</button>
          <button type="button">{'Remove'}</button>
        </Cell>
      </div>,
    );
    const manage = screen.getByRole('button', { name: 'Manage' });
    const cell = manage.closest('[role="cell"]');
    expect(cell).toHaveClass('md:items-end');
    // Every button of the cell is a child of the one group that sets the gap, the height and the alignment.
    const group = manage.parentElement as HTMLElement;
    expect(group).toHaveAttribute('data-layout', 'row');
    expect(group).toHaveClass('gap-2', 'md:justify-end');
    expect(screen.getByRole('button', { name: 'Remove' }).parentElement).toBe(group);
  });

  it('stacks more than two controls, or any when a table asks, in equal widths', () => {
    const { rerender } = render(
      <Cell actions>
        {['One', 'Two', 'Three'].map((name) => (
          <button key={name} type="button">
            {name}
          </button>
        ))}
      </Cell>,
    );
    const group = () => screen.getByRole('button', { name: 'One' }).parentElement;
    expect(group()).toHaveAttribute('data-layout', 'stack');
    expect(group()).toHaveClass('md:justify-items-stretch');
    rerender(
      <Cell actions layout="stack">
        <button type="button">{'One'}</button>
      </Cell>,
    );
    expect(group()).toHaveAttribute('data-layout', 'stack');
    rerender(
      <Cell actions layout="row">
        {['One', 'Two', 'Three'].map((name) => (
          <button key={name} type="button">
            {name}
          </button>
        ))}
      </Cell>,
    );
    expect(group()).toHaveAttribute('data-layout', 'row');
  });

  it('puts a note under the buttons, and draws no group for a cell with none', () => {
    const { container, rerender } = render(
      <Cell actions note={<p>{'Why it is off'}</p>}>
        <button type="button">{'Remove'}</button>
      </Cell>,
    );
    const group = screen.getByRole('button', { name: 'Remove' }).parentElement as HTMLElement;
    expect(group.nextElementSibling).toBe(screen.getByText('Why it is off'));
    rerender(<Cell actions>{null}</Cell>);
    expect(container.querySelector('[data-layout]')).toBeNull();
  });
});
