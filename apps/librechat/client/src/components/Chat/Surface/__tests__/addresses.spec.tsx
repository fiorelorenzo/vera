import React from 'react';
import { render, screen } from '@testing-library/react';
import CardNote from '~/components/Chat/ActionCard/CardNote';
import LinkedText, { splitAddresses } from '../addresses';

it('links an address by its site and leaves the sentence around it', () => {
  expect(
    splitAddresses('See https://www.example.com/listing/a_(front)?id=9, or http://example.org.'),
  ).toEqual([
    'See ',
    { href: 'https://www.example.com/listing/a_(front)?id=9', site: 'example.com' },
    ', or ',
    { href: 'http://example.org', site: 'example.org' },
    '.',
  ]);
});

it('links nothing but http and https addresses without credentials', () => {
  const text = 'javascript:alert(1) file:///etc/passwd https://user:secret@example.com/a';
  render(<LinkedText text={text} />);
  expect(screen.queryByRole('link')).toBeNull();
});

it('names a written address of a surface by its site, and leaves a named link and code as they are', () => {
  render(
    <CardNote
      addresses
      text="Page: https://www.example.com/a/long/path?q=1 and [the plan](https://example.org) in `https://example.net/x`"
    />,
  );
  const [page, named] = screen.getAllByRole('link');
  expect(page).toHaveTextContent(/^example\.com$/);
  expect(page).toHaveAttribute('href', 'https://www.example.com/a/long/path?q=1');
  expect(page).toHaveAttribute('rel', 'noopener noreferrer');
  expect(named).toHaveTextContent('the plan (example.org)');
  expect(screen.getAllByRole('link')).toHaveLength(2);
});
