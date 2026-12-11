import React from 'react';
import { render, screen } from '@testing-library/react';
import AgentLoader from '../AgentLoader';

describe('AgentLoader', () => {
  it('is three dots, hidden from assistive technology', () => {
    render(<AgentLoader className="size-4" />);
    const loader = screen.getByTestId('agent-loader');
    expect(loader).toHaveAttribute('aria-hidden', 'true');
    expect(loader.children).toHaveLength(3);
    expect(loader).not.toHaveAttribute('role');
  });

  it('moves only under motion-safe: every dot carries the animation behind the variant, none bare', () => {
    render(<AgentLoader className="size-4" />);
    for (const dot of Array.from(screen.getByTestId('agent-loader').children)) {
      expect(dot.className).toContain('motion-safe:animate-agent-loader');
      expect(dot.className.split(/\s+/)).not.toContain('animate-agent-loader');
    }
  });

  it('waves: each dot starts a beat after the one before it', () => {
    render(<AgentLoader className="size-4" />);
    const [first, second, third] = Array.from(screen.getByTestId('agent-loader').children);
    expect(first.className).not.toContain('animation-delay');
    expect(second.className).toContain('motion-safe:[animation-delay:160ms]');
    expect(third.className).toContain('motion-safe:[animation-delay:320ms]');
  });

  it('takes the colour of its text and the size its caller gives it', () => {
    render(<AgentLoader className="text-accent-primary size-3.5" />);
    const loader = screen.getByTestId('agent-loader');
    expect(loader.className).toContain('text-accent-primary');
    expect(loader.className).toContain('size-3.5');
    for (const dot of Array.from(loader.children)) {
      expect(dot.className).toContain('bg-current');
    }
  });
});
