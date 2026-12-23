import { titleFromReply } from './titleFromReply';

const ASKED = 'Can you help me plan the offsite of the Acme team in June?\nWe are twelve.';

describe('titleFromReply', () => {
  it.each([
    ['Acme offsite in June', 'Acme offsite in June'],
    ['**Title:** "Acme offsite in June"', 'Acme offsite in June'],
    [[{ type: 'text', text: '# Offsite di giugno\n' }], 'Offsite di giugno'],
  ])('keeps a reply that reads as a title (%j)', (reply, title) => {
    expect(titleFromReply(reply, ASKED)).toBe(title);
  });

  it.each([
    "Of course! I'd be happy to help you plan the offsite. When in June?",
    'Sure.',
    'Here are some ideas\n- a venue\n- a date',
    '',
  ])("takes the person's first words when the reply is an answer (%j)", (reply) => {
    expect(titleFromReply(reply, ASKED)).toBe('Can you help me plan the');
  });

  it('cuts a long word and ends on no punctuation', () => {
    expect(titleFromReply('', 'Ciao, come va?')).toBe('Ciao, come va');
    expect(titleFromReply('', 'x'.repeat(200))).toHaveLength(60);
    expect(titleFromReply('', '')).toBe('');
  });
});
