import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { RadioGroup, RadioGroupItem } from './RadioGroup';

function Harness({ disabled = false }: { disabled?: boolean }) {
  const [value, setValue] = useState('light');
  return (
    <RadioGroup aria-label="Tema" value={value} onValueChange={setValue}>
      <RadioGroupItem id="l" value="light" aria-label="Chiaro" />
      <RadioGroupItem id="d" value="dark" aria-label="Scuro" disabled={disabled} />
      <RadioGroupItem id="s" value="system" aria-label="Sistema" />
    </RadioGroup>
  );
}

describe('RadioGroup', () => {
  it('is one radiogroup with one tab stop on the chosen item', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.getByRole('radiogroup', { name: 'Tema' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Chiaro' })).toHaveAttribute('aria-checked', 'true');
    await user.tab();
    expect(screen.getByRole('radio', { name: 'Chiaro' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('radio', { name: 'Chiaro' })).not.toHaveFocus();
  });

  it('moves focus with the arrows, wrapping at the end, and Space chooses', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.tab();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('radio', { name: 'Scuro' })).toHaveFocus();
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(screen.getByRole('radio', { name: 'Chiaro' })).toHaveFocus();
    await user.keyboard('{ArrowUp} ');
    expect(screen.getByRole('radio', { name: 'Sistema' })).toHaveAttribute('aria-checked', 'true');
  });

  it('skips a disabled item and keeps the mark neutral dark', async () => {
    const user = userEvent.setup();
    render(<Harness disabled />);
    await user.tab();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('radio', { name: 'Sistema' })).toHaveFocus();
    expect(screen.getByRole('radio', { name: 'Chiaro' }).className).toContain(
      'data-[state=checked]:border-text-primary',
    );
  });
});
