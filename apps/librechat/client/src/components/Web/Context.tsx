import { createContext } from 'react';
import type { SearchRefType } from 'librechat-data-provider';
import { resolveCitation } from './answerSources';
import type * as t from './types';
import { useSearchContext } from '~/Providers';

export interface CitationContextType {
  hoveredCitationId: string | null;
  setHoveredCitationId: (id: string | null) => void;
}

export const CitationContext = createContext<CitationContextType>({
  hoveredCitationId: null,
  setHoveredCitationId: () => {},
});

export function useCitation({
  turn,
  index,
  refType,
}: {
  turn: number;
  index: number;
  refType?: SearchRefType | string;
}): (t.Citation & t.Reference) | undefined {
  const { searchResults } = useSearchContext();
  if (!refType) {
    return undefined;
  }
  return resolveCitation(searchResults, { turn, refType, index });
}

export function useCompositeCitations(
  citations: Array<{ turn: number; refType: SearchRefType | string; index: number }>,
): Array<t.Citation & t.Reference> {
  const { searchResults } = useSearchContext();
  return citations.flatMap((citation) => resolveCitation(searchResults, citation) ?? []);
}
