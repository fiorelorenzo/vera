import { createContext, useContext, useMemo } from 'react';
import * as Ariakit from '@ariakit/react';
import type { ReactNode } from 'react';
import type { SearchResultData, TMessageContentParts } from 'librechat-data-provider';
import type { AnswerSources, NumberedSource } from './answerSources';
import { FaviconImage } from './SourceHovercard';
import { numberSources, textsOf } from './answerSources';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/**
 * LOR-1056. The web sources of one answer, numbered in the order its text first cites them. The citation markers in the text and the
 * list under the answer both read it, so a marker and its row always carry the same number. Absent outside an answer (a
 * citation drawn there keeps the labelled pill it always had).
 */
const AnswerSourcesContext = createContext<AnswerSources | null>(null);

export const useAnswerSources = () => useContext(AnswerSourcesContext);

export function AnswerSourcesProvider({
  content,
  searchResults,
  children,
}: {
  content: Array<TMessageContentParts | undefined> | undefined;
  searchResults: Record<string, SearchResultData> | undefined;
  children: ReactNode;
}) {
  const value = useMemo(
    () => numberSources(textsOf(content), searchResults),
    [content, searchResults],
  );
  return <AnswerSourcesContext.Provider value={value}>{children}</AnswerSourcesContext.Provider>;
}

/** The source card: logo, title, domain, the passage when the search kept one, and the way to the page. */
function SourceCard({
  source,
}: {
  source: Pick<NumberedSource, 'link' | 'title' | 'domain' | 'snippet'>;
}) {
  const localize = useLocalize();
  return (
    <div data-testid="source-card" className="flex flex-col gap-1.5 text-sm">
      <div className="flex items-center gap-2">
        <FaviconImage domain={source.domain} />
        <span className="text-text-secondary min-w-0 flex-1 truncate text-xs">{source.domain}</span>
      </div>
      <span className="text-text-primary font-medium">{source.title || source.link}</span>
      {source.snippet !== '' && (
        <p className="text-text-secondary line-clamp-4 text-xs break-words">{source.snippet}</p>
      )}
      <a
        href={source.link}
        target="_blank"
        rel="noopener noreferrer"
        className="text-text-primary hover:text-text-secondary focus-visible:ring-text-primary mt-0.5 w-fit text-xs font-medium underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
      >
        {localize('com_ui_open_source')}
      </a>
    </div>
  );
}

const NUMBER_BOX =
  'inline-flex size-[18px] shrink-0 items-center justify-center rounded border border-border-heavy bg-surface-secondary text-[11px] font-medium leading-none tabular-nums text-text-primary';

/**
 * The marker in the text: the source's number. A pointer opens its card on hover, a finger on a tap (a bottom sheet under 768px), and a
 * keyboard on Enter. The card holds the link, so the marker itself never leaves the page.
 */
export function SourceMarker({ source }: { source: NumberedSource }) {
  const localize = useLocalize();
  const hovercard = Ariakit.useHovercardStore({ showTimeout: 150, hideTimeout: 150 });
  return (
    <Ariakit.HovercardProvider store={hovercard}>
      <Ariakit.HovercardAnchor
        render={
          <button
            type="button"
            data-testid="source-marker"
            aria-label={localize('com_ui_source_number', { 0: String(source.n), 1: source.domain })}
            onClick={() => hovercard.toggle()}
            className={cn(
              NUMBER_BOX,
              'duration-motion-fast hover:bg-surface-hover relative mx-0.5 -translate-y-px cursor-pointer align-middle transition-colors',
              'focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none',
              "max-md:after:absolute max-md:after:-inset-3 max-md:after:content-['']",
            )}
          >
            {source.n}
          </button>
        }
      />
      <Ariakit.Hovercard
        portal={true}
        gutter={10}
        unmountOnHide={true}
        backdrop={<div className="bg-surface-overlay/50 z-[139] md:hidden" />}
        wrapperProps={{
          className:
            'max-md:!fixed max-md:!w-full max-md:!inset-x-0 max-md:!bottom-0 max-md:!left-0 max-md:!top-auto max-md:![transform:none]',
        }}
        className={cn(
          'border-border-medium bg-surface-secondary text-text-primary z-[999] w-[320px] max-w-[calc(100vw-2rem)] rounded-xl border p-3 shadow-lg',
          'max-md:z-[140] max-md:w-full max-md:max-w-none max-md:rounded-b-none max-md:p-4',
          'motion-safe:duration-motion-fast origin-top -translate-y-1 opacity-0 motion-safe:transition-[opacity,transform]',
          'data-[enter]:translate-y-0 data-[enter]:opacity-100',
          'data-[leave]:-translate-y-1 data-[leave]:opacity-0',
        )}
      >
        <SourceCard source={source} />
      </Ariakit.Hovercard>
    </Ariakit.HovercardProvider>
  );
}

/** The list under the answer: each cited source with its number, logo, title and domain; a row opens the page. */
export function SourcesList() {
  const localize = useLocalize();
  const answer = useAnswerSources();
  if (answer == null || answer.sources.length === 0) {
    return null;
  }
  return (
    <section
      data-testid="answer-sources"
      aria-label={localize('com_sources_title')}
      className="border-border-light mt-3 border-t pt-2"
    >
      <h3 className="text-text-secondary px-1 pb-1 text-xs font-medium">
        {localize('com_sources_title')}
      </h3>
      <ol className="flex flex-col">
        {answer.sources.map((source) => (
          <li key={source.link}>
            <a
              href={source.link}
              target="_blank"
              rel="noopener noreferrer"
              className="duration-motion-fast hover:bg-surface-hover focus-visible:ring-text-primary flex min-h-11 items-center gap-2.5 rounded-lg px-1 py-1.5 no-underline transition-colors focus-visible:ring-2 focus-visible:outline-none md:min-h-9"
            >
              <span className={NUMBER_BOX}>{source.n}</span>
              <FaviconImage domain={source.domain} />
              <span className="min-w-0 flex-1">
                <span className="text-text-primary block truncate text-sm font-medium">
                  {source.title || source.domain}
                </span>
                <span className="text-text-secondary block truncate text-xs">{source.domain}</span>
              </span>
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
}
