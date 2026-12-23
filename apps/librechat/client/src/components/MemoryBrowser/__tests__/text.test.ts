import { splitMemoryText, whenBeyond } from '../text';

const SENTENCE = 'The kettle is descaled every month.';

it('takes a text apart into its sentence and every fact written after it', () => {
  expect(
    splitMemoryText(
      `${SENTENCE} | When: 2026-11-17 | Where: the kitchen | Involving: Sam, Ada | It keeps the taste`,
    ),
  ).toEqual({
    sentence: SENTENCE,
    when: '2026-11-17',
    where: 'the kitchen',
    involving: 'Sam, Ada',
    why: 'It keeps the taste',
  });
});

it('takes the parts that are there, in any number', () => {
  expect(splitMemoryText(`${SENTENCE} | Involving: Sam`)).toEqual({
    sentence: SENTENCE,
    involving: 'Sam',
  });
  expect(splitMemoryText(`${SENTENCE} | Where: the kitchen | It keeps the taste`)).toEqual({
    sentence: SENTENCE,
    where: 'the kitchen',
    why: 'It keeps the taste',
  });
});

it('leaves a text with no labelled part whole, bars and all', () => {
  for (const text of [
    'Run `ps | grep node` before restarting.',
    'Choose tea | coffee | water at the desk.',
    'When: the sentence starts like a label.',
    'A note | when: lower case is not a label | Wherever: nor is this',
  ]) {
    expect(splitMemoryText(text)).toEqual({ sentence: text });
  }
});

it('keeps a bar that belongs to the sentence in it', () => {
  expect(splitMemoryText('Pipe a | b to see both. | Where: the shell')).toEqual({
    sentence: 'Pipe a | b to see both.',
    where: 'the shell',
  });
});

it('keeps a label written twice in the sentence, losing no word', () => {
  expect(splitMemoryText(`${SENTENCE} | Where: the kitchen | Where: the office`)).toEqual({
    sentence: `${SENTENCE} | Where: the office`,
    where: 'the kitchen',
  });
});

it('trims the spaces around the parts', () => {
  expect(splitMemoryText(`  ${SENTENCE}  | When: as of June   | It keeps the taste   `)).toEqual({
    sentence: SENTENCE,
    when: 'as of June',
    why: 'It keeps the taste',
  });
});

it('drops the unfinished end of a text the server cut inside the tail, and only of a cut one', () => {
  const long = 'The kettle is descaled every month, in the kitchen, by whoever is in. '
    .repeat(3)
    .trim();
  const cut = (tail: string) => (long + tail).padEnd(200, ' ').slice(0, 200);
  for (const tail of [' | ', ' | Wh', ' | When:', ' | Invol']) {
    expect(splitMemoryText(cut(tail)).sentence).toBe(long);
  }
  expect(splitMemoryText(cut(' | Where: the kitchen | Invo'))).toEqual({
    sentence: long,
    where: 'the kitchen',
  });
  expect(splitMemoryText('Type a | W').sentence).toBe('Type a | W');
});

it('compares a written day with the local day of the record, the one shown beside it', () => {
  const justAfterMidnight = new Date(2026, 10, 17, 0, 30).toISOString();
  const justBeforeMidnight = new Date(2026, 10, 17, 23, 30).toISOString();
  expect(whenBeyond('2026-11-17', justAfterMidnight)).toBeUndefined();
  expect(whenBeyond('2026-11-17', justBeforeMidnight)).toBeUndefined();
});

it('keeps the written "When" only where it says more than the day the record holds', () => {
  const at = '2026-11-17T12:00:00.000Z';
  expect(whenBeyond('2026-11-17', at)).toBeUndefined();
  expect(whenBeyond('2026-11-17 to 2026-11-20', at)).toBe('2026-11-17 to 2026-11-20');
  expect(whenBeyond('2026-10-01', at)).toBe('2026-10-01');
  expect(whenBeyond('2026-11-17', null)).toBe('2026-11-17');
});
