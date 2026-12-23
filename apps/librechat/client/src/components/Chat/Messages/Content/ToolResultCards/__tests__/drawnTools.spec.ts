import { readFileSync } from 'fs';
import { join } from 'path';
import { RESULT_CARD_TOOLS, cutUnreadFields } from 'librechat-data-provider';
import { RESULT_CARD_PARSERS } from '../index';

it('draws no result card whose result a reload would cut: each parser is in the list the server reads', () => {
  expect(Object.keys(RESULT_CARD_PARSERS).sort()).toEqual(Object.keys(RESULT_CARD_TOOLS).sort());
});

const fixture = (name: string): string => readFileSync(join(__dirname, 'fixtures', name), 'utf8');

/** Adds what no card reads, long, to every item of a result. */
const described = (output: string): string => {
  const long = 'a long description nobody draws '.repeat(40);
  if (!output.trim().startsWith('{')) {
    return output.replace(/^( *)(identifier|id): .*$/gm, `$&\n$1description: ${long}`);
  }
  const result = JSON.parse(output) as Record<string, Array<Record<string, unknown>>>;
  const list = result.issues ?? result.data;
  list.forEach((item) => Object.assign(item, { body: long, metadata: { note: long } }));
  return JSON.stringify(result);
};

it.each([
  ['linearIssues', 'linear-list-issues.json'],
  ['linearIssues', 'linear-list-issues-indented.txt'],
  ['stripeList', 'stripe-charges.json'],
  ['stripeList', 'stripe-customers.json'],
  ['stripeList', 'stripe-invoices.json'],
  ['stripeList', 'stripe-payment-intents.json'],
  ['stripeList', 'stripe-subscriptions.json'],
  ['calendarEvents', 'gws-get-events.txt'],
] as const)('draws the same %s card from the cut result of %s', (kind, name) => {
  const whole = described(fixture(name));
  const stored = JSON.stringify([{ type: 'text', text: whole }]);
  const card = RESULT_CARD_PARSERS[kind](whole);
  expect(card).not.toBeNull();
  for (const output of [whole, stored]) {
    const cut = cutUnreadFields(kind, output);
    expect(RESULT_CARD_PARSERS[kind](cut)).toEqual(card);
    if (kind !== 'calendarEvents') {
      expect(cut).not.toContain('nobody draws');
    }
  }
});
