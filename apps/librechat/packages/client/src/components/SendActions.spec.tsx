import React from 'react';
import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { SendActions } from './SendActions';

/**
 * Renders the hovercard eagerly. Ariakit's real show path depends on pointer
 * timers and layout, and these assertions are about which rows this module
 * renders, not about Ariakit's hover behavior. The same substitution is made in
 * `DuringRunSendButton.test.tsx`, whose 13 tests cover the populated rows
 * through this module's other host.
 */
jest.mock('@ariakit/react', () => ({
  ...jest.requireActual('@ariakit/react'),
  HovercardProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  HovercardAnchor: ({ render }: { render: React.ReactElement }) => render,
  Hovercard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const anchor = (
  <button type="button" aria-label="Send">
    send
  </button>
);

describe('SendActions', () => {
  /** A host may pass a list that is sometimes empty — a settled run offers no
   *  alternate submission — and must not have to branch for it. */
  it('renders the anchor alone when there is nothing else to offer', () => {
    const { container } = render(<SendActions anchor={anchor} actions={[]} label="More" />);

    expect(screen.getByLabelText('Send')).toBeInTheDocument();
    expect(container.querySelectorAll('button')).toHaveLength(1);
  });

  it('offers each action beside the anchor', () => {
    const steer = jest.fn();
    const queue = jest.fn();
    render(
      <SendActions
        anchor={anchor}
        label="More"
        actions={[
          { key: 'steer', label: 'Steer', kbd: '⏎', onClick: steer },
          { key: 'queue', label: 'Queue', onClick: queue },
        ]}
      />,
    );

    expect(screen.getByLabelText('Send')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Queue').closest('button') as HTMLButtonElement);
    expect(queue).toHaveBeenCalledTimes(1);
    expect(steer).not.toHaveBeenCalled();
  });

  /** A disabled row's action refuses its chord too, so the hint would advertise
   *  a key that does nothing. */
  it('withholds a disabled row and its chord', () => {
    const onClick = jest.fn();
    render(
      <SendActions
        anchor={anchor}
        label="More"
        actions={[{ key: 'queue', label: 'Queue', kbd: '⌘⏎', disabled: true, onClick }]}
      />,
    );

    const row = screen.getByText('Queue').closest('button') as HTMLButtonElement;
    expect(row).toHaveAttribute('aria-disabled', 'true');
    expect(row.querySelector('kbd')).toBeNull();
    fireEvent.click(row);
    expect(onClick).not.toHaveBeenCalled();
  });

  describe('with a chevron', () => {
    const rows = [
      { key: 'queue', label: 'After this response', selected: true, onClick: jest.fn() },
      {
        key: 'steer',
        label: 'Add to the answer',
        description: 'It joins the answer as it is written',
        onClick: jest.fn(),
      },
    ];

    /** A touch screen cannot hover, so the list opens from a press on the chevron and shows the primary row marked. */
    it('opens the list from the chevron, marks the primary row and runs the one pressed', () => {
      render(<SendActions anchor={anchor} label="More" actions={rows} trigger="chevron" />);

      expect(screen.queryByRole('menu')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'More' }));

      const menu = screen.getByRole('menu');
      const queue = within(menu).getByText('After this response').closest('[role=menuitem]');
      expect(queue?.querySelector('svg.lucide-check')).not.toBeNull();
      expect(within(menu).getByText('It joins the answer as it is written')).toBeInTheDocument();
      fireEvent.click(within(menu).getByText('Add to the answer'));
      expect(rows[1].onClick).toHaveBeenCalledTimes(1);
      expect(rows[0].onClick).not.toHaveBeenCalled();
    });
  });
});
