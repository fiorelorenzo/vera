import { render, screen } from '@testing-library/react';
import { TriangleAlert } from 'lucide-react';
import { StatusBadge } from './StatusBadge';

describe('StatusBadge with little room', () => {
  it('wraps its words inside its cell instead of cutting them, and never grows past it', () => {
    const { container } = render(
      <StatusBadge tone="warning" icon={TriangleAlert} label="Each person signs in" />,
    );
    const cls = container.firstElementChild?.className ?? '';
    expect(cls).toContain('max-w-full');
    expect(cls).toContain('min-h-[22px]');
    expect(cls).not.toMatch(/whitespace-nowrap|(^| )h-\[22px\]/);
    expect(screen.getByText('Each person signs in').className).not.toContain('truncate');
  });
});
