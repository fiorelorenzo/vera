/**
 * The note of an action card: markdown limited to emphasis, a short list, code spans and links, drawn through react-markdown's safe
 * tree (never raw HTML, never an image, never an autolinked address fetched). A link is an `open` effect in disguise
 * (docs/develop/write-approval-gate.md, rule 6): only `https`, with its host written after it, in a new tab with `noopener noreferrer`.
 * A drawn surface also asks for `addresses`: a written address is then a link named by its site (`Surface/addresses.tsx`).
 */
import { memo } from 'react';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import { AddressLink, siteName, splitAddresses } from '~/components/Chat/Surface/addresses';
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

function PlainLink({ href, children }: { href?: string; children?: ReactNode }): ReactNode {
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
}

const components: Components = {
  a: ({ href, children }) => <PlainLink href={href}>{children}</PlainLink>,
  p: ({ children }) => <p className="[overflow-wrap:anywhere]">{children}</p>,
  ul: ({ children }) => <ul className="ms-5 list-disc space-y-0.5">{children}</ul>,
  ol: ({ children }) => <ol className="ms-5 list-decimal space-y-0.5">{children}</ol>,
  code: ({ children }) => (
    <code className="bg-surface-tertiary rounded px-1 font-mono text-xs">{children}</code>
  ),
};

type Tree = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: Tree[];
};

/** Turns the addresses written in plain words into links, outside links and code. */
function linkAddresses(node: Tree): void {
  if (node.tagName === 'a' || node.tagName === 'code' || node.children == null) {
    return;
  }
  node.children = node.children.flatMap((child) => {
    if (child.type !== 'text') {
      linkAddresses(child);
      return [child];
    }
    return splitAddresses(child.value ?? '').map(
      (part): Tree =>
        typeof part === 'string'
          ? { type: 'text', value: part }
          : {
              type: 'element',
              tagName: 'a',
              properties: { href: part.href },
              children: [{ type: 'text', value: part.href }],
            },
    );
  });
}

const rehypeAddresses = () => linkAddresses;

const sameAddress = (words: string, href: string): boolean => {
  try {
    return new URL(words).href === new URL(href).href;
  } catch {
    return false;
  }
};

/** A link whose words are its own address is named by its site; any other link keeps the rule above. */
const addressed: Components = {
  ...components,
  a({ href = '', children }) {
    const words = Array.isArray(children) ? children.join('') : children;
    const site = typeof words === 'string' && sameAddress(words, href) ? siteName(href) : null;
    return site == null ? (
      <PlainLink href={href}>{children}</PlainLink>
    ) : (
      <AddressLink href={href} site={site} />
    );
  },
};

/** Links that are not `https` are turned into plain text by the `a` component; this keeps the library from rewriting the rest. */
const keepUrl = (url: string): string => url;

export default memo(function CardNote({
  text,
  className = 'text-text-primary text-sm',
  addresses = false,
}: {
  text: string;
  className?: string;
  addresses?: boolean;
}) {
  return (
    <div className={cn('space-y-2', className)} data-testid="action-card-note">
      <ReactMarkdown
        allowedElements={ALLOWED}
        unwrapDisallowed
        skipHtml
        urlTransform={keepUrl}
        rehypePlugins={addresses ? [rehypeAddresses] : undefined}
        components={addresses ? addressed : components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
