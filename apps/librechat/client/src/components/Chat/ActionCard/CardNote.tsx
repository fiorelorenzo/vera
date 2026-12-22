/**
 * The note of an action card: markdown limited to emphasis, a short list, code spans and links, drawn through react-markdown's safe
 * tree (never raw HTML, never an image, never an autolinked address fetched). A link is an `open` effect in disguise
 * (docs/write-approval-gate.md, rule 6): only `https`, with its host written after it, in a new tab with `noopener noreferrer`.
 */
import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import { cn } from '~/utils';

const ALLOWED = ['p', 'strong', 'em', 'ul', 'ol', 'li', 'code', 'a', 'br'];

/** The host of an `https` URL with no credentials, or null when the link is anything else. */
export function safeLinkHost(href: string | undefined): string | null {
  if (href == null) {
    return null;
  }
  try {
    const url = new URL(href);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
      return null;
    }
    return url.host;
  } catch {
    return null;
  }
}

const components: Components = {
  a({ href, children }) {
    const host = safeLinkHost(href);
    if (host == null) {
      return <span>{children}</span>;
    }
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-text-primary underline underline-offset-2"
      >
        {children}
        <span className="text-text-secondary no-underline"> ({host})</span>
      </a>
    );
  },
  p: ({ children }) => <p className="[overflow-wrap:anywhere]">{children}</p>,
  ul: ({ children }) => <ul className="ms-5 list-disc space-y-0.5">{children}</ul>,
  ol: ({ children }) => <ol className="ms-5 list-decimal space-y-0.5">{children}</ol>,
  code: ({ children }) => (
    <code className="bg-surface-tertiary rounded px-1 font-mono text-xs">{children}</code>
  ),
};

/** Links that are not `https` are turned into plain text by the `a` component; this keeps the library from rewriting the rest. */
const keepUrl = (url: string): string => url;

export default memo(function CardNote({
  text,
  className = 'text-text-primary text-sm',
}: {
  text: string;
  className?: string;
}) {
  return (
    <div className={cn('space-y-2', className)} data-testid="action-card-note">
      <ReactMarkdown
        allowedElements={ALLOWED}
        unwrapDisallowed
        skipHtml
        urlTransform={keepUrl}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
