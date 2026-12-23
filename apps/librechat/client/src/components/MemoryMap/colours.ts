/**
 * The colour a project is told apart by, the same on the map and in the list of projects beside it. There are eight series tokens; more
 * projects than that take the series again, towards the text and then towards the ground, so that each has a colour of its own up to 24.
 */
export const SERIES_TOKENS = 8;

export const TINTS = [
  { towards: null, share: 0 },
  { towards: '--text-primary', share: 0.5 },
  { towards: '--surface-secondary', share: 0.45 },
] as const;

/** As many colours as projects are told apart by; more wrap. */
export const PROJECT_COLOURS = SERIES_TOKENS * TINTS.length;

/** The CSS colour of the `index`th project of the layout; a project with no name (memories of no project) is grey. */
export function projectColour(index: number, name: string): string {
  if (name === '') return 'rgb(var(--text-tertiary))';
  const at = index % PROJECT_COLOURS;
  const series = `rgb(var(--series-${(at % SERIES_TOKENS) + 1}))`;
  const { towards, share } = TINTS[Math.floor(at / SERIES_TOKENS)];
  return towards == null
    ? series
    : `color-mix(in srgb, ${series}, rgb(var(${towards})) ${Math.round(share * 100)}%)`;
}
