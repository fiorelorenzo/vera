import { humanizeModelId } from './modelLabel';

describe('humanizeModelId', () => {
  it.each([
    ['claude-opus-5-5', 'Claude Opus 5.5'],
    ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5'],
    ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
    ['gpt-5-mini', 'GPT 5 mini'],
    ['anthropic/claude-opus-5', 'Claude Opus 5'],
    ['gemini-2-5-pro', 'Gemini 2.5 Pro'],
  ])('%s -> %s', (id, label) => {
    expect(humanizeModelId(id)).toBe(label);
  });

  it('returns the id when nothing readable is left', () => {
    expect(humanizeModelId('---')).toBe('---');
  });
});
