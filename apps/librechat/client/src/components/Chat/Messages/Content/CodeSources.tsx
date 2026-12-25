/**
 * TENANT-ONLY. The files the code reader showed in one answer, so that a `path:line` the answer cites opens that line on GitHub at the
 * commit it was read at (`utils/codeCalls.ts`). Absent outside an answer, and inside a link the text already has.
 */
import { createContext, useContext, useMemo, useRef } from 'react';
import { ContentTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { citedLineUrl, codeFiles, isCodeReaderCall } from '~/utils/codeCalls';
import type { CodeFile } from '~/utils/codeCalls';

const CodeSourcesContext = createContext<Map<string, CodeFile> | null>(null);

function outputsOf(content: Array<TMessageContentParts | undefined> | undefined): string[] {
  const outputs: string[] = [];
  for (const part of content ?? []) {
    if (part?.type !== ContentTypes.TOOL_CALL) {
      continue;
    }
    const call = part[ContentTypes.TOOL_CALL] as { name?: string; output?: unknown } | undefined;
    if (isCodeReaderCall(call?.name) && typeof call?.output === 'string') {
      outputs.push(call.output);
    }
  }
  return outputs;
}

export function CodeSourcesProvider({
  content,
  children,
}: {
  content: Array<TMessageContentParts | undefined> | undefined;
  children: ReactNode;
}) {
  /** The same outputs are the same array, so a streaming answer does not redraw its code at every word. */
  const kept = useRef<string[]>([]);
  const next = outputsOf(content);
  if (next.length !== kept.current.length || next.some((each, i) => each !== kept.current[i])) {
    kept.current = next;
  }
  const outputs = kept.current;
  const value = useMemo(() => (outputs.length === 0 ? null : codeFiles(outputs)), [outputs]);
  return <CodeSourcesContext.Provider value={value}>{children}</CodeSourcesContext.Provider>;
}

/** Keeps what a link holds out of it: a link inside a link is no link. */
export function NoCodeSources({ children }: { children: ReactNode }) {
  return <CodeSourcesContext.Provider value={null}>{children}</CodeSourcesContext.Provider>;
}

/** The address of the line `children` cites, when it is one the answer read. */
export function useCitedLine(children: ReactNode): string | undefined {
  const files = useContext(CodeSourcesContext);
  if (files === null) {
    return undefined;
  }
  const text = Array.isArray(children) && children.length === 1 ? children[0] : children;
  return typeof text === 'string' ? citedLineUrl(text, files) : undefined;
}
