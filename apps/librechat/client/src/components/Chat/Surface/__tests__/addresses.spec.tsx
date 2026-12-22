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

it('says where on the site a link of a fact or a table goes, briefly', () => {
  render(
    <LinkedText
      path
      text="https://www.example.com/listings/42?ref=a https://example.org/ https://example.net/a-very-long-first-segment-of-a-path"
    />,
  );
  expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual([
    'example.com/listings…',
    'example.org',
    'example.net/a-very-long-first-segmen…',
  ]);
});
