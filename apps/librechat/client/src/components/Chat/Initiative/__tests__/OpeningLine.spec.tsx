import { fireEvent, render, screen } from '@testing-library/react';
import OpeningLine from '../OpeningLine';

/** jsdom lays nothing out: here a line of the page holds twenty characters, 28 px high. */
const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return Math.ceil((this.textContent?.length ?? 0) / 20) * 28;
    },
  });
});
afterAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', height as PropertyDescriptor);
});

it('draws a line that fits its three lines as it is', () => {
  render(<OpeningLine text="Answer the offer today." />);

  expect(screen.getByText('Answer the offer today.')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

it('ends a longer line at a word with an ellipsis, and a press shows all of it', () => {
  const text =
    'The thing that counts most is the answer about the fee, which has been waiting since Monday.';
  render(<OpeningLine text={text} />);

  const line = screen.getByRole('button');
  expect(line.textContent).toBe('The thing that counts most is the answer about the fee…');
  expect(line.getAttribute('aria-expanded')).toBe('false');

  fireEvent.click(line);

  expect(line.textContent).toBe(text);
  expect(line.getAttribute('aria-expanded')).toBe('true');
});
