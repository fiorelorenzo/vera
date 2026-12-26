import { render, screen } from '@testing-library/react';
import { ContentTypes, Tools } from 'librechat-data-provider';
import type { TMessage, TMessageContentParts } from 'librechat-data-provider';
import { CodeSourcesProvider, useCitedLine } from '../CodeSources';

const SHA = 'c'.repeat(40);

const earlier = {
  messageId: 'first',
  content: [
    {
      type: ContentTypes.TOOL_CALL,
      tool_call: { id: 't1', name: 'repo_read_mcp_code-reader', args: '{}', output: '' },
    },
  ],
  attachments: [
    {
      type: Tools.structured_content,
      toolCallId: 't1',
      [Tools.structured_content]: {
        code: [{ repository: 'acme/app', commit: SHA, paths: ['src/a.ts'] }],
      },
    },
  ],
} as unknown as TMessage;

const mockMessages: TMessage[] = [
  earlier,
  { messageId: 'second', parentMessageId: 'first' } as TMessage,
  /** Another branch of the same conversation, which read nothing. */
  { messageId: 'sibling', parentMessageId: 'root' } as TMessage,
];

jest.mock('~/data-provider', () => ({
  useCachedMessages: (_id: string, select: (messages: TMessage[]) => string) => ({
    data: select(mockMessages),
  }),
}));

function Cited({ text }: { text: string }) {
  const href = useCitedLine(text);
  return href === undefined ? <span>{text}</span> : <a href={href}>{text}</a>;
}

const answer = (messageId: string, text: string) =>
  render(
    <CodeSourcesProvider
      content={[{ type: ContentTypes.TEXT, text } as TMessageContentParts]}
      attachments={undefined}
      messageId={messageId}
      conversationId="c1"
    >
      <Cited text="src/a.ts:3" />
    </CodeSourcesProvider>,
  );

describe('a citation in a follow-up answer', () => {
  it('opens the line of a file an earlier answer of the conversation read', () => {
    answer('second', 'As I said, `src/a.ts:3`.');
    expect(screen.getByRole('link')).toHaveAttribute(
      'href',
      `https://github.com/acme/app/blob/${SHA}/src/a.ts#L3`,
    );
  });

  it('takes nothing from another branch of the conversation', () => {
    answer('sibling', 'As I said, `src/a.ts:3`.');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('takes nothing from an answer that came after it', () => {
    answer('first', 'As I said, `src/a.ts:3`.');
    expect(screen.queryByRole('link')).toBeNull();
  });
});
