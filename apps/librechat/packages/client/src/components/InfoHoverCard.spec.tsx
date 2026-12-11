import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import InfoHoverCard from './InfoHoverCard';

describe('InfoHoverCard', () => {
  it('opens on a tap and closes on the next one, since a touch never hovers', () => {
    render(<InfoHoverCard text="What this setting does" />);
    const trigger = screen.getByRole('button', { name: 'What this setting does' });
    const tap = () => {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'pointerType', { value: 'touch' });
      fireEvent(trigger, event);
    };
    expect(screen.queryByText('What this setting does')).toBeNull();
    tap();
    expect(screen.getByText('What this setting does')).toBeInTheDocument();
    tap();
    expect(screen.queryByText('What this setting does')).toBeNull();
  });
});
