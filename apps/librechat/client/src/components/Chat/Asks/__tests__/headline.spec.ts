import { TITLE_CHARS, headline, under } from '../headline';

it('takes the first sentence, and leaves the rest to go under it', () => {
  const whole = 'Which currency for Swiss clients? The price page shows euros only.';
  const title = headline(whole);

  expect(title).toBe('Which currency for Swiss clients?');
  expect(under(whole, title)).toBe('The price page shows euros only.');
});

it('cuts a long sentence at a clause, else at a word, and keeps the whole of it under the title', () => {
  const clause = `The export is ready and the checks passed on every machine, ${'and much more '.repeat(8)}so?`;
  const words = `Should the export ${'of the monthly figures '.repeat(8)}run tonight?`;

  expect(headline(clause)).toBe('The export is ready and the checks passed on every machine…');
  const cut = headline(words);
  expect(cut.endsWith('…')).toBe(true);
  expect(cut.length).toBeLessThanOrEqual(TITLE_CHARS + 1);
  expect(words.startsWith(`${cut.slice(0, -1)} `)).toBe(true);
  expect(under(words, cut)).toBe(words);
});

it.each([
  'Should the invoices go through a hosted provider, e.g. Stripe, for this?',
  'Devo scrivere al sig. Rossi o alla sede?',
  'Postgres vs. SQLite, which one?',
  'Should the button say “Are you sure? This cannot be undone” or less?',
  'Il bottone dice «Sei sicuro? Non si torna indietro» o no?',
  'Is `a ? b : c` fine here?',
])('ends no sentence inside an abbreviation, a quotation or code: %s', (question) => {
  expect(headline(`${question} The page has no button yet.`)).toBe(question);
});
