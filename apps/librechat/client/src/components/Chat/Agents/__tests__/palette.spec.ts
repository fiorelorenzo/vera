import fs from 'fs';
import path from 'path';

/**
 * LOR-718: the coding-agent surfaces draw only in the app's named colour tokens. A raw hex, an rgb()/hsl() literal, a
 * Tailwind default-palette class (`text-blue-500`, `bg-white`), a scale step of the app's own raw palette (`gray-500`,
 * `green-600`), or a token name the theme does not define is a colour outside the palette: it would not follow the
 * tenant's accent or the dark theme. The stock spinner is out as well: the loader is `AgentLoader`.
 */
const TOKENS_CSS = path.resolve(
  __dirname,
  '../../../../../../packages/client/src/theme/tokens.css',
);

const DIR = path.resolve(__dirname, '..');
const sources = fs
  .readdirSync(DIR)
  .filter((name) => /\.(tsx|ts)$/.test(name))
  .map((name) => ({ name, text: fs.readFileSync(path.join(DIR, name), 'utf8') }));

/** Strips comments, so a sentence about a colour is not read as one. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** Every colour token the theme declares, by its Tailwind name (`--color-text-primary` is `text-primary`). */
const tokens = new Set(
  Array.from(fs.readFileSync(TOKENS_CSS, 'utf8').matchAll(/--color-([\w-]+):/g), (m) => m[1]),
);
const UTILITY = '(?:text|bg|border|ring|divide|fill|stroke|outline|from|to|via)';

describe('the agent surfaces and the palette', () => {
  it('has sources to read', () => {
    expect(sources.map((s) => s.name)).toEqual(
      expect.arrayContaining(['AgentChips.tsx', 'AgentLaunchCard.tsx', 'RunTranscript.tsx']),
    );
  });

  it.each(sources.map((s) => [s.name, code(s.text)]))('%s writes no raw colour', (_name, text) => {
    expect(text).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(text).not.toMatch(/\b(?:rgb|rgba|hsl|hsla|oklch)\(/);
    expect(text).not.toMatch(/-\[(?:#|rgb|hsl)/);
    const defaults = new RegExp(
      `\\b${UTILITY}-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\\d+\\b`,
      'g',
    );
    expect(text.match(defaults) ?? []).toEqual([]);
    expect(text.match(new RegExp(`\\b${UTILITY}-(?:white|black)\\b`, 'g')) ?? []).toEqual([]);
  });

  it.each(sources.map((s) => [s.name, code(s.text)]))(
    '%s names only tokens the theme defines',
    (_name, text) => {
      // `text-text-primary`, `bg-surface-hover`, `border-status-warning-border`, `ring-ring-primary`, `text-accent-primary/40`.
      const named = new RegExp(
        `\\b${UTILITY}-((?:text|surface|border|status|accent|ring|link|header)-[a-z-]+?)(?:/\\d+)?(?=[\\s"'\`:\\]]|$)`,
        'g',
      );
      const unknown = [...text.matchAll(named)]
        .map((m) => m[1])
        // `border-border-light` keeps its own name; `text-text-xs`-style size words are not colours.
        .filter((name) => !tokens.has(name));
      expect(unknown).toEqual([]);
    },
  );

  it.each(sources.map((s) => [s.name, code(s.text)]))('%s has no stock spinner', (_name, text) => {
    expect(text).not.toMatch(/LoaderCircle|Loader2|animate-spin|<Spinner/);
  });

  it('keeps the info blue out of the agents: working is the accent', () => {
    for (const { name, text } of sources) {
      expect([name, /status-info/.test(code(text))]).toEqual([name, false]);
    }
  });
});
