import { ChevronRight, Search } from 'lucide-react';
import type { GuideDoor, GuidePage } from './api';
import { marked, searchGuide, wordsOf } from './search';
import { GUIDE_GROUPS } from './groups';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const ROW =
  'hover:bg-surface-hover focus-visible:ring-ring-primary flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-start focus-visible:ring-2 focus-visible:outline-none';

function Marked({ text, words }: { text: string; words: string[] }) {
  return marked(text, words).map((run, i) =>
    run.hit ? (
      <mark key={i} className="bg-status-warning-subtle text-text-primary rounded-sm">
        {run.text}
      </mark>
    ) : (
      run.text
    ),
  );
}

/** TENANT-ONLY. The guide's search field and, under it, its pages by reader or what the search found. */
export default function GuideList({
  pages,
  current,
  query,
  onQuery,
  onPick,
}: {
  pages: GuidePage[];
  current?: string;
  query: string;
  onQuery: (query: string) => void;
  onPick: (id: string) => void;
}) {
  const localize = useLocalize();
  const appTitle = useGetStartupConfig().data?.appTitle ?? '';
  const words = wordsOf(query);
  const hits = searchGuide(pages, query);

  return (
    <nav aria-label={localize('com_guide_title')}>
      <div className="relative mb-3">
        <Search
          aria-hidden="true"
          className="text-text-tertiary pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
        />
        <input
          type="search"
          value={query}
          maxLength={100}
          autoComplete="off"
          aria-label={localize('com_guide_search')}
          placeholder={localize('com_guide_search')}
          onChange={(event) => onQuery(event.target.value)}
          className="border-border-medium bg-surface-secondary text-text-primary focus-visible:outline-text-primary h-11 w-full min-w-0 rounded-lg border pr-3 pl-9 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
        />
      </div>
      {words.length > 0 ? (
        <>
          <p role="status" className="text-text-secondary px-3 py-1 text-xs">
            {hits.length === 0
              ? localize('com_guide_none')
              : localize('com_guide_found', { 0: String(hits.length) })}
          </p>
          <ul className="divide-border-light divide-y">
            {hits.map(({ page, snippet }) => (
              <li key={page.id}>
                <button type="button" className={cn(ROW, 'block')} onClick={() => onPick(page.id)}>
                  <span className="text-text-secondary block text-xs">
                    {localize(GUIDE_GROUPS[page.door], { 0: appTitle })}
                  </span>
                  <span className="block text-sm font-medium">
                    <Marked text={page.title} words={words} />
                  </span>
                  <span className="text-text-secondary line-clamp-2 text-xs">
                    <Marked text={snippet} words={words} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        (Object.keys(GUIDE_GROUPS) as GuideDoor[]).map((door) => {
          const own = pages.filter((page) => page.door === door);
          return own.length === 0 ? null : (
            <div key={door} role="group" aria-labelledby={`guide-group-${door}`} className="mb-3">
              <h2
                id={`guide-group-${door}`}
                className="text-text-secondary px-3 pt-2 pb-1 text-xs font-semibold"
              >
                {localize(GUIDE_GROUPS[door], { 0: appTitle })}
              </h2>
              <ul className="divide-border-light divide-y">
                {own.map((page) => (
                  <li key={page.id}>
                    <button
                      type="button"
                      aria-current={page.id === current ? 'page' : undefined}
                      className={cn(ROW, page.id === current && 'bg-surface-active-alt')}
                      onClick={() => onPick(page.id)}
                    >
                      <span className="min-w-0 flex-1 text-sm font-medium">{page.title}</span>
                      <ChevronRight
                        aria-hidden="true"
                        className="text-text-tertiary h-4 w-4 shrink-0"
                      />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          );
        })
      )}
    </nav>
  );
}
