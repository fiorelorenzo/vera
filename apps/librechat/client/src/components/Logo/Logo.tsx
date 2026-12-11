/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The one component that draws a connector's or a site's logo (LOR-785), wherever one is listed or managed: the Connectors and Browsers
 * areas of Settings, a voice's connectors, the browser panel's tabs and history, and the setup wizards when they land. It is decoration
 * with the name beside it (`alt=""`, hidden from assistive technology). While the picture loads the tile is empty (a letter that gave way to a picture on the first paint read as a missing logo), and for good when there is none, it
 * is the letter mark: the first two letters of the name on a tile in one hue of the tenant's palette (`packages/core/brand`; the hue is chosen
 * from the name; the dark theme takes the palette's dark triple), or on the neutral tile where no palette is at hand, so a row is never a
 * broken image and nothing jumps when the picture arrives. A picture is only ever an `<img>` (an SVG included), never markup in the page.
 */
import { createContext, useContext, useEffect, useState } from 'react';
import type { ComponentProps, CSSProperties } from 'react';
import { cn } from '~/utils';
import { hueFor, useLogo } from './logo';
import { OWN_TOOL_ICONS } from './ownTools';
import type { OwnTool } from './ownTools';
import type { LogoPaletteMap, LogoRef } from './logo';

/**
 * The two letters a tile shows when it has no picture (`docs/design/DECISIONS.md`, 2026-12-01: never one letter alone): the first of each of the
 * first two words, else the first two letters of the only word.
 */
export function initialsOf(name: string): string {
  const words = name
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  const letters =
    words.length > 1
      ? words.slice(0, 2).map((word) => Array.from(word)[0])
      : Array.from(words[0] ?? '').slice(0, 2);
  const mark = letters.join('').toUpperCase();
  return mark === '' ? '?' : mark;
}

/** The palette the letter marks of a subtree draw from: the Settings area provides the tenant's (with what is staged), the browser panel fetches it. */
export const LogoPalette = createContext<LogoPaletteMap | undefined>(undefined);

/** 22, 24 and 28 pixels, the reference sheet's tiles (`assistant-component-system`): a chip, a choice in a list, a row of a list. The letters are 38% of the tile. */
const SIZES = {
  xs: 'h-[22px] w-[22px] rounded-md text-[0.52rem] leading-none tracking-wide',
  sm: 'h-6 w-6 rounded-md text-[0.57rem] leading-none tracking-wide',
  md: 'h-7 w-7 rounded-md text-[0.665rem] leading-none tracking-wide',
} as const;

/** The icon inside a tile of Vera's own tool, by the tile's size: a glyph is a little smaller than its tile. */
const ICON_SIZES = { xs: 'h-3.5 w-3.5', sm: 'h-3.5 w-3.5', md: 'h-4 w-4' } as const;

/** A tile with the icon of one of Vera's own tools: no picture is fetched, so it is never the letter mark. */
function OwnToolMark({
  tool,
  size,
  className,
}: {
  tool: OwnTool;
  size: keyof typeof SIZES;
  className?: string;
}) {
  const Icon = OWN_TOOL_ICONS[tool];
  return (
    <span
      aria-hidden="true"
      data-testid="logo"
      data-logo="icon"
      data-tool={tool}
      className={cn(
        'border-border-light bg-surface-secondary text-text-primary inline-flex shrink-0 items-center justify-center overflow-hidden border',
        SIZES[size],
        className,
      )}
    >
      <Icon className={ICON_SIZES[size]} strokeWidth={1.75} aria-hidden="true" focusable="false" />
    </span>
  );
}

/** The palette's colours reach the tile as custom properties, so the theme (the `dark` class) picks the triple without any script. */
const HUE_TILE =
  'border-[color:var(--logo-ring)] bg-[color:var(--logo-bg)] text-[color:var(--logo-fg)] dark:border-[color:var(--logo-ring-dark)] dark:bg-[color:var(--logo-bg-dark)] dark:text-[color:var(--logo-fg-dark)]';

function PictureLogo({
  logo,
  name,
  hue,
  size = 'md',
  palette,
  className,
}: {
  /** What to fetch the picture of; none (an installation's own service, a page the panel will not describe) is the letter mark. */
  logo?: LogoRef | null;
  /** What it is called: its first letter is the mark, and the hue is chosen from it. */
  name: string;
  /** What the hue is chosen from, where the name is not stable (a title that is translated); the name by default. */
  hue?: string;
  size?: keyof typeof SIZES;
  palette?: LogoPaletteMap;
  className?: string;
}) {
  const inherited = useContext(LogoPalette);
  const src = useLogo(logo);
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  const pending = src === undefined;
  const drawn = typeof src === 'string' && !broken;
  const state = drawn ? 'image' : 'letter';

  const colours = palette ?? inherited;
  const chosen = hueFor(hue ?? name, colours);
  const entry = chosen === null ? undefined : colours?.[chosen];
  const letter = initialsOf(name);
  const tinted = !drawn && !pending && entry !== undefined;

  return (
    <span
      aria-hidden="true"
      data-testid="logo"
      data-logo={pending ? 'pending' : state}
      data-hue={tinted ? (chosen ?? undefined) : undefined}
      data-letter={drawn || pending ? undefined : letter}
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-hidden border font-semibold',
        SIZES[size],
        // The letter is drawn by the tile itself, not written into it: a row's text (and a label's) is its name and nothing else.
        drawn || pending
          ? 'border-border-light bg-surface-secondary'
          : 'before:content-[attr(data-letter)]',
        !drawn &&
          !pending &&
          !tinted &&
          'border-border-light bg-surface-tertiary text-text-secondary',
        tinted && HUE_TILE,
        className,
      )}
      style={
        tinted
          ? ({
              '--logo-bg': entry.bg,
              '--logo-fg': entry.fg,
              '--logo-ring': entry.ring,
              '--logo-bg-dark': (entry.dark ?? entry).bg,
              '--logo-fg-dark': (entry.dark ?? entry).fg,
              '--logo-ring-dark': (entry.dark ?? entry).ring,
            } as CSSProperties)
          : undefined
      }
    >
      {drawn ? (
        <img
          src={src}
          alt=""
          draggable={false}
          className="h-full w-full object-contain"
          onError={() => setBroken(true)}
        />
      ) : null}
    </span>
  );
}

export function Logo(props: ComponentProps<typeof PictureLogo>) {
  const { logo, size = 'md', className } = props;
  return logo?.kind === 'own' ? (
    <OwnToolMark tool={logo.tool} size={size} className={className} />
  ) : (
    <PictureLogo {...props} />
  );
}
