import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { PersonCell, PersonMark, initialsOf } from '../PersonMark';

describe('initialsOf', () => {
  it('takes the first letter of the first two words of the name', () => {
    expect(initialsOf('ada@example.com', 'Ada Fox')).toBe('AF');
    expect(initialsOf('x@example.com', 'giulia')).toBe('G');
    expect(initialsOf('x@example.com', 'Anna Maria Rossi')).toBe('AM');
  });

  it('falls back to the address: the start of it and the letter after its first separator', () => {
    expect(initialsOf('anna.rossi@example.com')).toBe('AR');
    expect(initialsOf('giulia@example.com', null)).toBe('G');
    expect(initialsOf('', '')).toBe('?');
  });
});

describe('PersonMark', () => {
  it('draws the avatar when the person set one, and no letters', () => {
    const { container } = render(
      <PersonMark email="a@example.com" name="Anna" avatar="/images/a/avatar.png" />,
    );
    const mark = screen.getByTestId('person-mark');
    expect(mark.dataset.person).toBe('avatar');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/images/a/avatar.png');
    expect(mark.getAttribute('aria-hidden')).toBe('true');
  });

  it('draws the initials when there is no avatar', () => {
    render(<PersonMark email="a@example.com" name="Anna Verdi" avatar={null} />);
    const mark = screen.getByTestId('person-mark');
    expect(mark.dataset.person).toBe('initials');
    expect(mark.dataset.initials).toBe('AV');
  });

  it('goes back to the initials when the picture does not load, so nothing is a broken image', () => {
    const { container } = render(
      <PersonMark email="a@example.com" name="Anna" avatar="https://img.example/a.png" />,
    );
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    expect(screen.getByTestId('person-mark').dataset.person).toBe('initials');
    expect(container.querySelector('img')).toBeNull();
  });
});

describe('PersonCell', () => {
  it('shows the name with the address under it, and the address alone for a person with no name', () => {
    const { unmount } = render(
      <PersonCell
        email="ada@example.com"
        profiles={{ 'ada@example.com': { name: 'Ada', avatar: null } }}
        suffix="(you)"
      />,
    );
    expect(screen.getByText('Ada (you)')).toBeTruthy();
    expect(screen.getByText('ada@example.com')).toBeTruthy();
    unmount();
    render(<PersonCell email="giulia@example.com" profiles={{}} />);
    expect(screen.getAllByText('giulia@example.com')).toHaveLength(1);
  });
});
