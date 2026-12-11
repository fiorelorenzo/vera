import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen } from '@testing-library/react';
import SkillState from '../SkillState';

jest.mock('@librechat/client', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));

describe('SkillState', () => {
  it('is one sentence and one named action, with no icon and no heading of its own', () => {
    const onAction = jest.fn();
    const { container } = render(
      <SkillState title="No skill here yet." actionLabel="Write a skill" onAction={onAction} />,
    );

    expect(screen.getByText('No skill here yet.')).toBeInTheDocument();
    expect(container.querySelector('svg')).toBeNull();
    expect(screen.queryByRole('heading')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Write a skill' }));
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('draws no action when there is nothing to do, and reads an error out as an alert', () => {
    render(
      <SkillState variant="error" title="That skill is not here." description="Try another." />,
    );

    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('That skill is not here.');
    expect(screen.getByText('Try another.')).toBeInTheDocument();
  });
});
