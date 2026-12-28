import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { VoiceModelControl } from '../models/Defaults';
import { EMPTY_STAGED } from '../ops';
import type { ModelJob } from '../types';

jest.mock('~/hooks/Config/useFirstAgentName', () => ({
  __esModule: true,
  default: () => 'Vera',
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const provider = {
  id: 'claude',
  kind: 'anthropic',
  label: 'Claude',
  models: [
    { id: 'opus', label: 'Opus' },
    { id: 'sonnet', label: 'Sonnet' },
  ],
};
const delegated: ModelJob = {
  id: 'voice:posts',
  kind: 'delegated',
  group: 'answer',
  help: '',
  path: ['voices', 0, 'model'],
  fallback: 'claude/sonnet',
  direct: 'claude/opus',
};

const setup = (voice: Record<string, unknown>) => {
  const onChange = jest.fn();
  render(
    <VoiceModelControl
      index={0}
      voiceId="posts"
      jobs={[delegated]}
      label="Model"
      config={{ models: { providers: [provider] }, voices: [voice] }}
      staged={EMPTY_STAGED}
      canWrite
      onChange={onChange}
    />,
  );
  return onChange;
};

describe("a voice's model", () => {
  it("is Vera's default while the file names none, with the faster model delegated work runs on", () => {
    setup({ id: 'posts' });
    expect(screen.getByRole('radio', { name: "Vera's default: Opus" })).toBeChecked();
    expect(
      screen.getByText('On the default, work another agent hands it runs on Sonnet.'),
    ).toBeTruthy();
  });

  it('can be put back on the default once chosen', () => {
    const onChange = setup({ id: 'posts', model: 'claude/sonnet' });
    expect(screen.getByRole('radio', { name: 'Sonnet' })).toBeChecked();
    expect(screen.queryByText(/work another agent hands it/)).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: "Vera's default: Opus" }));
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'model'], undefined);
  });
});
