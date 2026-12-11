import { render, screen } from '@testing-library/react';
import { CircleCheck, CircleX, OctagonX, Square } from 'lucide-react';
import { StatusBadge } from './StatusBadge';

describe('StatusBadge', () => {
  it('says the state in words and draws an icon that assistive technology skips', () => {
    const { container } = render(
      <StatusBadge tone="success" icon={CircleCheck} label="Approvato" />,
    );
    expect(screen.getByText('Approvato')).toBeInTheDocument();
    const icon = container.querySelector('svg');
    expect(icon).toHaveAttribute('aria-hidden', 'true');
  });

  it.each([
    ['success', 'text-status-success'],
    ['error', 'text-status-error'],
    ['warning', 'text-status-warning'],
    ['info', 'text-status-info'],
    ['neutral', 'text-status-neutral'],
  ] as const)('takes the %s colours', (tone, cls) => {
    render(<StatusBadge tone={tone} icon={Square} label="Stato" />);
    expect(screen.getByText('Stato').closest('[data-tone]')?.className).toContain(cls);
  });

  it('keeps two states of one tone apart by their icon', () => {
    const { container } = render(
      <>
        <StatusBadge tone="error" icon={CircleX} label="Rifiutato" />
        <StatusBadge tone="error" icon={OctagonX} label="Non riuscito" />
      </>,
    );
    const [a, b] = Array.from(container.querySelectorAll('svg')).map((s) =>
      s.getAttribute('class'),
    );
    expect(a).not.toEqual(b);
  });

  it('puts the V mark where the icon is while the state is still happening', () => {
    const { container } = render(
      <StatusBadge tone="neutral" icon={Square} label="In corso" busy />,
    );
    expect(screen.getByText('In corso')).toBeInTheDocument();
    expect(container.querySelectorAll('svg')).toHaveLength(1);
    expect(container.querySelector('svg')?.getAttribute('class')).not.toContain('lucide');
  });
});
