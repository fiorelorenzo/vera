/**
 * TENANT-ONLY. The files the code reader showed in one answer and in the ones before it, so that a `path:line` the answer cites opens
 * that line on GitHub at the commit it was read at (`utils/codeCalls.ts`). Absent outside an answer, and inside a link the text
 * already has.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { TAttachment, TMessage, TMessageContentParts } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { CodeFile, CodeRead } from '~/utils/codeCalls';
import { citedLineUrl, codeFiles, codeReads } from '~/utils/codeCalls';
import { textsOf } from '~/components/Web/answerSources';
import { useCachedMessages } from '~/data-provider';

const CodeSourcesContext = createContext<Map<string, CodeFile> | null>(null);

/** A `path:line` in code marks: only an answer that has one looks at the answers before it. */
const CITES = /`[^`\n]+:\d+(-\d+)?`/;
const NONE = '[]';

/** What the answers above `messageId` on its own branch showed, oldest first: a sibling's reading is not this answer's. */
function readsAbove(messages: TMessage[], messageId: string): CodeRead[] {
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  const reads: CodeRead[][] = [];
  let at = byId.get(byId.get(messageId)?.parentMessageId ?? '');
  while (at) {
    byId.delete(at.messageId);
    reads.push(codeReads(at.content, at.attachments));
    at = byId.get(at.parentMessageId ?? '');
  }
  return reads.reverse().flat();
}

/** Reads the conversation's history, already cached, for what the answers before `messageId` showed. */
function Earlier({
  conversationId,
  messageId,
  onReads,
}: {
  conversationId: string;
  messageId: string;
  onReads: (reads: string) => void;
}) {
  /** A string, so that an answer is drawn again only when what was read before it changes. */
  const select = useCallback(
    (messages: TMessage[]) => JSON.stringify(readsAbove(messages, messageId)),
    [messageId],
  );
  const { data = NONE } = useCachedMessages(conversationId, select);
  useEffect(() => onReads(data), [data, onReads]);
  return null;
}

export function CodeSourcesProvider({
  content,
  attachments,
  messageId,
  conversationId,
  children,
}: {
  content: Array<TMessageContentParts | undefined> | undefined;
  attachments: TAttachment[] | undefined;
  messageId: string;
  conversationId?: string | null;
  children: ReactNode;
}) {
  const [earlier, setEarlier] = useState(NONE);
  const cites = useMemo(() => textsOf(content).some((text) => CITES.test(text)), [content]);
  /** The same reads are the same string, so a streaming answer does not draw its code again at every word. */
  const own = JSON.stringify(codeReads(content, attachments));
  const value = useMemo(() => {
    const reads = [...(JSON.parse(earlier) as CodeRead[]), ...(JSON.parse(own) as CodeRead[])];
    return reads.length === 0 ? null : codeFiles(reads);
  }, [earlier, own]);
  return (
    <>
      {cites && conversationId ? (
        <Earlier conversationId={conversationId} messageId={messageId} onReads={setEarlier} />
      ) : null}
      <CodeSourcesContext.Provider value={value}>{children}</CodeSourcesContext.Provider>
    </>
  );
}

/** Keeps what a link holds out of it: a link inside a link is no link. */
export function NoCodeSources({ children }: { children: ReactNode }) {
  return <CodeSourcesContext.Provider value={null}>{children}</CodeSourcesContext.Provider>;
}

/** The address of the line `children` cites, when it is one an answer read. */
export function useCitedLine(children: ReactNode): string | undefined {
  const files = useContext(CodeSourcesContext);
  if (files === null) {
    return undefined;
  }
  const text = Array.isArray(children) && children.length === 1 ? children[0] : children;
  return typeof text === 'string' ? citedLineUrl(text, files) : undefined;
}
