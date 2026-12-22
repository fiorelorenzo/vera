/** TENANT-ONLY (LOR-1698): a picked skill is in the same place on the turn it is picked and on every later one. */
import { formatAgentMessages } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import { buildSkillPrimeContentParts, injectSkillPrimes } from '~/agents/skills';
import { placePickedSkills } from '~/agents/pickedSkills';

const skill = { name: 'filing', body: 'File each invoice by month.' };

it('opens the second turn the way the first one opened', () => {
  const first = [new HumanMessage('file the invoices')];
  injectSkillPrimes({
    initialMessages: first,
    indexTokenCountMap: {},
    manualSkillPrimes: [skill] as never,
  });

  const { payload, indexTokenCountMap } = placePickedSkills({
    payload: [
      { role: 'user', content: 'file the invoices' },
      {
        role: 'assistant',
        content: [
          ...buildSkillPrimeContentParts([skill], { runId: 'answer-1' }),
          { type: 'text', text: 'Done.' },
        ],
      },
      { role: 'user', content: 'and the receipts' },
    ],
    indexTokenCountMap: { 0: 4, 1: 7, 2: 5 },
    skills: new Map([[skill.name, skill.body]]),
    countTokens: () => 9,
  });
  const second = formatAgentMessages(
    payload as never,
    indexTokenCountMap,
    undefined,
    new Map([[skill.name, skill.body]]),
  ).messages;

  /** A string and one text block are the same to the provider. */
  const read = (messages: typeof second) =>
    messages.map((message) => [
      message.getType(),
      typeof message.content === 'string'
        ? message.content
        : message.content.map((block) => (block as { text?: string }).text).join(''),
    ]);
  expect(read(second)).toEqual([
    ...read(first as typeof second),
    ['ai', 'Done.'],
    ['human', 'and the receipts'],
  ]);
  expect(indexTokenCountMap).toEqual({ 0: 9, 1: 4, 2: 7, 3: 5 });
});
