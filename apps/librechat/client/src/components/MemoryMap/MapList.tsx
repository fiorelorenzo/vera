import { ChevronRight } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { TypeChip } from '../MemoryBrowser/MemoryCards';
import { cleanMemoryText } from '../MemoryBrowser/text';
import KindGlyph from './KindGlyph';
import { GREY, SERIES } from './scene';
import type { Scene, SceneNode } from './scene';
import { formatWhen } from '~/utils/format';
import { cn } from '~/utils';
import store from '~/store';

/** The same colour the island is drawn with, as a token class (no raw value): the dot that ties a row to its island. */
const DOT: Record<number, string> = {
  [GREY]: 'bg-border-heavy',
  0: 'bg-series-1',
  1: 'bg-series-2',
  2: 'bg-series-3',
  3: 'bg-series-4',
  4: 'bg-series-5',
  5: 'bg-series-6',
  6: 'bg-series-7',
  7: 'bg-series-8',
};

/** The same colour as a text colour, for a shape drawn as an outline. */
const INK: Record<number, string> = {
  [GREY]: 'fill-border-heavy',
  0: 'fill-series-1',
  1: 'fill-series-2',
  2: 'fill-series-3',
  3: 'fill-series-4',
  4: 'fill-series-5',
  5: 'fill-series-6',
  6: 'fill-series-7',
  7: 'fill-series-8',
};

/** What ties a row to its place on the map: an entity's shape, an island's dot, nothing for a memory. Both in the colour of the island. */
function markOf(node: SceneNode): JSX.Element | null {
  if (node.kind === 'memory') return null;
  if (node.kind === 'entity') {
    return (
      <span className="mt-1 shrink-0">
        <KindGlyph
          kind={node.entityKind ?? 'other'}
          size={16}
          className={INK[node.colour % SERIES] ?? INK[GREY]}
        />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn('mt-1.5 size-3 shrink-0 rounded-full', DOT[node.colour % SERIES] ?? DOT[GREY])}
    />
  );
}

/**
 * What the map shows, as a list: every node of the level in the order of its weight, each a button that does what a click on the node does. It
 * is the page of a phone (themes, then a theme's entities, then an entity's memories, one tap each), and the way to every node for a keyboard
 * or a screen reader on a desktop.
 */
export default function MapList({
  scene,
  label,
  selectedKey,
  onOpen,
}: {
  scene: Scene;
  label: string;
  selectedKey: string | null;
  onOpen: (node: SceneNode) => void;
}) {
  const lang = useRecoilValue(store.lang);
  const nodes = scene.nodes.filter((node) => node.kind !== 'centre');
  const ordered = [...nodes].sort((a, b) => (scene.level === 'memories' ? 0 : b.weight - a.weight));
  return (
    <ul
      aria-label={label}
      data-testid="memory-map-list"
      className="divide-border-light flex flex-col divide-y"
    >
      {ordered.map((node) => {
        const selected = node.key === selectedKey;
        return (
          <li key={node.key}>
            <button
              type="button"
              data-testid="memory-map-row"
              data-kind={node.kind}
              aria-current={selected ? 'true' : undefined}
              onClick={() => onOpen(node)}
              className={cn(
                'duration-motion-fast flex min-h-14 w-full items-start gap-3 px-3 py-3 text-left transition-colors',
                'hover:bg-surface-hover focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset',
                selected ? 'bg-surface-active-alt' : '',
              )}
            >
              {markOf(node)}
              <span className="min-w-0 flex-1">
                {node.kind === 'memory' ? (
                  <span className="flex flex-col gap-1.5">
                    <span dir="auto" className="text-text-primary text-sm break-words">
                      {cleanMemoryText(node.full ?? node.label)}
                    </span>
                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      {node.memoryType ? <TypeChip type={node.memoryType} /> : null}
                      {node.at ? (
                        <time dateTime={node.at} className="text-text-secondary text-xs">
                          {formatWhen(node.at, lang)}
                        </time>
                      ) : null}
                    </span>
                  </span>
                ) : (
                  <>
                    <span className="text-text-primary block text-sm font-semibold break-words">
                      {node.label}
                    </span>
                    <span className="text-text-secondary block text-xs">{node.detail}</span>
                  </>
                )}
              </span>
              <ChevronRight
                className="text-text-tertiary mt-1 size-4 shrink-0"
                aria-hidden="true"
              />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
