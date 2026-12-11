import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { Switch } from './Switch';

function Harness({ disabled = false }: { disabled?: boolean }) {
  const [on, setOn] = useState(false);
  return <Switch aria-label="Notifiche" checked={on} onCheckedChange={setOn} disabled={disabled} />;
}

describe('Switch', () => {
  it('is a switch that Space and a click turn on and off, with its state in aria-checked', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const sw = screen.getByRole('switch', { name: 'Notifiche' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    await user.tab();
    expect(sw).toHaveFocus();
    await user.keyboard(' ');
    expect(sw).toHaveAttribute('aria-checked', 'true');
    await user.click(sw);
    expect(sw).toHaveAttribute('aria-checked', 'false');
  });

  it('is neutral dark when on, quiet when off, and casts no shadow', () => {
    const { rerender } = render(<Switch aria-label="x" checked />);
    const sw = screen.getByRole('switch');
    expect(sw.className).toContain('data-[state=checked]:bg-surface-inverted');
    expect(sw.className).not.toMatch(/shadow|blue|ring-offset-2 ring-blue/);
    expect(sw.firstElementChild?.className).not.toContain('shadow');
    rerender(<Switch aria-label="x" checked={false} />);
    expect(screen.getByRole('switch')).toHaveAttribute('data-state', 'unchecked');
  });

  it('does not change while disabled', async () => {
    const user = userEvent.setup();
    render(<Harness disabled />);
    await user.click(screen.getByRole('switch'));
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('switch')).toBeDisabled();
  });
});
