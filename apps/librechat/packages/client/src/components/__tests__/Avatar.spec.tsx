import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TUser } from 'librechat-data-provider';
import Avatar from '../Avatar';

const user = {
  id: 'u1',
  avatar: '/images/u1/avatar.png',
  name: 'Ada',
  email: 'ada@example.org',
} as TUser;

describe('Avatar while its picture loads (LOR-1138)', () => {
  it('shows a still disc and no loading mark, then the picture', () => {
    const { container } = render(<Avatar user={user} size={28} />);
    expect(screen.getByTestId('avatar-placeholder')).toBeInTheDocument();
    expect(container.querySelector('.spinner, [aria-busy="true"], .animate-spin')).toBeNull();
    fireEvent.load(screen.getByAltText("Ada's avatar"));
    expect(screen.queryByTestId('avatar-placeholder')).toBeNull();
    expect(screen.getByRole('img', { name: "Ada's avatar" })).toBeVisible();
  });
});
