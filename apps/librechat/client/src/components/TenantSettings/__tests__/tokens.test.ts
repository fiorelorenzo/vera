import fs from 'fs';
import path from 'path';

/**
 * The Settings area draws its status colours from the named status tokens (`text-status-error`, `bg-status-success-subtle`, ...),
 * which carry both themes. A palette step typed in a component (`text-red-600 dark:text-red-400`) is how one error reads in two
 * different reds across the area and a dark theme gets a colour nobody chose.
 */
const PALETTE_STEP =
  /\b(?:bg|text|border|ring|fill|stroke|outline|divide|from|to|via)-(?:red|green|amber|yellow|blue|orange|emerald|rose|sky|indigo|violet|purple|lime|teal|cyan|pink|fuchsia|slate|gray|zinc|neutral|stone)-\d{2,3}\b/;

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__tests__' ? [] : sources(full);
    }
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe('the Settings area colours', () => {
  it('uses no palette step outside the token layer', () => {
    const root = path.resolve(__dirname, '..');
    const offenders = sources(root).flatMap((file) =>
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          PALETTE_STEP.test(line)
            ? [`${path.relative(root, file)}:${index + 1}: ${line.trim()}`]
            : [],
        ),
    );
    expect(offenders).toEqual([]);
  });
});
