import { memo, useMemo } from 'react';
import remarkGfm from 'remark-gfm';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import { pictureUrl } from './api';
import type { GuidePage } from './api';

/** The page another page links to (`voices.md`, `../administer/voices.md`), when this person can read it. */
function linked(href: string, from: GuidePage, pages: GuidePage[]): string | null {
  const file = /(?:^|\/)([a-z0-9-]+)\.md(?:#.*)?$/.exec(href)?.[1];
  if (!file) {
    return null;
  }
  let door = from.door;
  if (href.includes('administer/')) {
    door = 'administer';
  } else if (href.includes('use/')) {
    door = 'use';
  }
  const id = `${door}/${file}`;
  return pages.some((page) => page.id === id) ? id : null;
}

/** TENANT-ONLY. One page of the guide, as written: its links open the page they name, its pictures come from the head. */
function GuideText({
  page,
  pages,
  onPage,
}: {
  page: GuidePage;
  pages: GuidePage[];
  onPage: (id: string) => void;
}) {
  const components = useMemo<Components>(
    () => ({
      h1: ({ children }) => (
        <h2 className="text-text-primary mb-2 text-xl font-semibold tracking-tight">{children}</h2>
      ),
      h2: ({ children }) => (
        <h3 className="text-text-primary mt-5 mb-1 text-base font-semibold">{children}</h3>
      ),
      h3: ({ children }) => (
        <h4 className="text-text-primary mt-4 mb-1 text-sm font-semibold">{children}</h4>
      ),
      p: ({ children }) => <p className="my-2">{children}</p>,
      ul: ({ children }) => <ul className="my-2 list-disc ps-5">{children}</ul>,
      ol: ({ children }) => <ol className="my-2 list-decimal ps-5">{children}</ol>,
      li: ({ children }) => <li className="my-1">{children}</li>,
      code: ({ children }) => (
        <code className="bg-surface-secondary rounded px-1 font-mono text-xs break-words">
          {children}
        </code>
      ),
      pre: ({ children }) => (
        <pre className="bg-surface-secondary my-2 overflow-x-auto rounded-lg p-3">{children}</pre>
      ),
      /* No wider than the phone it was taken on; a press opens it whole, to read a desktop one. */
      img: ({ src, alt }) => (
        <a
          href={pictureUrl(String(src))}
          target="_blank"
          rel="noreferrer"
          className="focus-visible:ring-ring-primary my-3 block w-full max-w-97.5 rounded-lg focus-visible:ring-2 focus-visible:outline-none"
        >
          <img
            src={pictureUrl(String(src))}
            alt={alt ?? ''}
            loading="lazy"
            className="border-border-light h-auto w-full rounded-lg border"
          />
        </a>
      ),
      a: ({ href = '', children }) => {
        if (/^https?:\/\//.test(href)) {
          return (
            <a href={href} target="_blank" rel="noreferrer" className="text-link underline">
              {children}
            </a>
          );
        }
        const id = linked(href, page, pages);
        if (id === null) {
          return <>{children}</>;
        }
        return (
          <button
            type="button"
            className="text-link focus-visible:ring-ring-primary rounded-sm text-start underline focus-visible:ring-2 focus-visible:outline-none"
            onClick={() => onPage(id)}
          >
            {children}
          </button>
        );
      },
    }),
    [page, pages, onPage],
  );
  return (
    <article className="text-text-primary text-sm leading-relaxed break-words">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {page.body}
      </ReactMarkdown>
    </article>
  );
}

export default memo(GuideText);
