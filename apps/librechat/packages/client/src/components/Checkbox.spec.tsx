import '@testing-library/jest-dom';
import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import type { CheckedState } from '@radix-ui/react-checkbox';
import { Checkbox, CheckboxGlyph } from './Checkbox';

function Harness({ start = false }: { start?: CheckedState }) {
  const [state, setState] = useState<CheckedState>(start);
  return <Checkbox aria-label="Tutti" checked={state} onCheckedChange={setState} />;
}

describe('Checkbox interaction', () => {
  it('toggles with Space and a click and reports the state to assistive technology', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const box = screen.getByRole('checkbox', { name: 'Tutti' });
    expect(box).toHaveAttribute('aria-checked', 'false');
    await user.tab();
    await user.keyboard(' ');
    expect(box).toHaveAttribute('aria-checked', 'true');
    await user.click(box);
    expect(box).toHaveAttribute('aria-checked', 'false');
  });

  it('exposes the partial state as mixed, drawn as a bar, and a click makes it checked', async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness start="indeterminate" />);
    const box = screen.getByRole('checkbox');
    expect(box).toHaveAttribute('aria-checked', 'mixed');
    expect(container.querySelector('svg.lucide-minus')).not.toBeNull();
    await user.click(box);
    expect(box).toHaveAttribute('aria-checked', 'true');
    expect(container.querySelector('svg.lucide-check')).not.toBeNull();
  });

  it('is neutral dark when chosen, not the stock blue', () => {
    render(<Checkbox aria-label="x" checked />);
    const cls = screen.getByRole('checkbox').className;
    expect(cls).toContain('data-[state=checked]:bg-surface-inverted');
    expect(cls).not.toContain('blue');
  });
});

describe('Checkbox', () => {
  it('reads its corner and unchecked fill from the checkbox roles', () => {
    render(<Checkbox aria-label="Probe" />);

    const box = screen.getByRole('checkbox', { name: 'Probe' });
    expect(box).toHaveClass(
      'rounded-theme-checkbox',
      'theme-checkbox-fill:bg-checkbox-fill',
      'data-[state=checked]:bg-surface-inverted',
    );
    expect(box).not.toHaveClass('rounded-sm');
  });

  it("lets a caller's corner replace the checkbox role", () => {
    render(<Checkbox aria-label="Probe" className="rounded-full" />);

    const box = screen.getByRole('checkbox', { name: 'Probe' });
    expect(box).toHaveClass('rounded-full');
    expect(box).not.toHaveClass('rounded-theme-checkbox');
  });
});

describe('Checkbox fade variant', () => {
  it('eases the check fill over 300ms and snaps under reduced motion', () => {
    render(<Checkbox aria-label="Fading" variant="fade" />);

    expect(screen.getByRole('checkbox', { name: 'Fading' })).toHaveClass(
      'transition',
      'duration-300',
      'ease-in-out',
      'motion-reduce:transition-none',
    );
  });

  it('keeps the default checkbox free of motion', () => {
    render(<Checkbox aria-label="Plain" />);

    expect(screen.getByRole('checkbox', { name: 'Plain' })).not.toHaveClass('transition');
  });
});

describe('CheckboxGlyph', () => {
  it('paints the unchecked fill role only while unchecked', () => {
    const { container, rerender } = render(<CheckboxGlyph checked={false} />);
    const glyph = container.firstElementChild;

    expect(glyph).toHaveClass('rounded-theme-checkbox', 'theme-checkbox-fill:bg-checkbox-fill');
    expect(glyph).not.toHaveClass('bg-surface-inverted');

    rerender(<CheckboxGlyph checked />);

    expect(glyph).toHaveClass('rounded-theme-checkbox', 'bg-surface-inverted');
    expect(glyph).not.toHaveClass('theme-checkbox-fill:bg-checkbox-fill');
  });
});
