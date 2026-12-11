import { Search } from 'lucide-react';
import type { AgentItem, ItemFilter, ItemStatus } from './items/types';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { itemKey } from './items/selectors';
import { useLocalize } from '~/hooks';
import ToolCard from './ToolCard';
import { Loading } from '~/components/Loading';

type View = NonNullable<ItemFilter['view']>;

interface MarketplaceCatalogProps {
  items: AgentItem[];
  selectedIds: Set<string>;
  onToggle: (item: AgentItem) => void;
  onConfigure?: (item: AgentItem) => void;
  view?: View;
  isLoadingSkills?: boolean;
  skillsInView?: boolean;
  /** Compound `kind:id` keys of the user's favorited items. */
  favoriteKeys?: Set<string>;
  onToggleFavorite?: (item: AgentItem) => void;
  /** Overrides the default per-view empty message (e.g. "No skills found"). */
  emptyKey?: TranslationKeys;
  /** Accessible label for the grid; defaults to the marketplace label. */
  ariaLabel?: string;
  /** Live state per item, such as an MCP server's connection. */
  statusFor?: (item: AgentItem) => ItemStatus | undefined;
}

const EMPTY_COPY_KEYS: Record<View, TranslationKeys> = {
  marketplace: 'com_ui_tools_search_no_results',
  mine: 'com_ui_tools_view_mine_empty',
  favorites: 'com_ui_tools_view_favorites_empty',
};

export default function MarketplaceCatalog({
  items,
  selectedIds,
  onToggle,
  onConfigure,
  view = 'marketplace',
  isLoadingSkills = false,
  skillsInView = false,
  favoriteKeys,
  onToggleFavorite,
  emptyKey,
  ariaLabel,
  statusFor,
}: MarketplaceCatalogProps) {
  const localize = useLocalize();
  const isWaiting = isLoadingSkills && skillsInView;

  if (items.length === 0 && !isWaiting) {
    return (
      <div role="status" className="flex flex-col items-center justify-center py-16 text-center">
        <Search className="text-text-tertiary size-8 opacity-40" aria-hidden="true" />
        <p className="text-text-secondary mt-3 text-sm">
          {localize(emptyKey ?? EMPTY_COPY_KEYS[view])}
        </p>
      </div>
    );
  }

  return (
    <ul
      className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3"
      aria-label={ariaLabel ?? localize('com_ui_tools_marketplace')}
      aria-busy={isWaiting}
    >
      {items.map((item) => (
        <li key={itemKey(item)}>
          <ToolCard
            item={item}
            selected={selectedIds.has(itemKey(item))}
            onToggle={onToggle}
            onConfigure={onConfigure}
            isFavorited={favoriteKeys?.has(itemKey(item)) ?? false}
            onToggleFavorite={onToggleFavorite}
            status={statusFor?.(item)}
          />
        </li>
      ))}
      {isWaiting && (
        <li className="col-span-full flex">
          <Loading label={localize('com_ui_loading')} />
        </li>
      )}
    </ul>
  );
}
