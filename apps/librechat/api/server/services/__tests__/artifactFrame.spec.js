const fs = require('fs');
const path = require('path');
const {
  FRAME,
  TOKENS,
  MEASURE_SCRIPT,
  renderShell,
  injectReset,
  themeOf,
} = require('../artifactFrame');

const CLIENT = path.resolve(__dirname, '../../../../client/src');
/** The stock value of every theme property lives in the client package's `defaults.css` (style.css imports it through `tokens.css`). */
const STYLE = fs.readFileSync(
  path.resolve(__dirname, '../../../../packages/client/src/theme/defaults.css'),
  'utf8',
);

/** The declarations of the first block `selector {` opens at the start of a line in the head's theme defaults. */
function block(selector) {
  const start = STYLE.search(new RegExp(`^${selector.replace('.', '\\.')} \\{`, 'm'));
  expect(start).toBeGreaterThanOrEqual(0);
  return STYLE.slice(STYLE.indexOf('{', start) + 1, STYLE.indexOf('\n}', start));
}

/** A token's `r g b` triplet in `scope`, following `var(--other)` through the scope and then the palette in `:root`. */
function token(scope, name) {
  const declared = (text, key) => new RegExp(`--${key}:\\s*([^;]+);`).exec(text)?.[1].trim();
  let value = declared(block(scope), name);
  const palette = block(':root');
  for (let guard = 0; value?.startsWith('var('); guard += 1) {
    const inner = /var\(--([a-z0-9-]+)\)/.exec(value)[1];
    value = declared(block(scope), inner) ?? declared(palette, inner);
    expect(guard).toBeLessThan(5);
  }
  return value;
}

describe('the frame is drawn from the head’s own values', () => {
  it.each([
    ['light', 'html'],
    ['dark', '.dark'],
  ])('the shell’s %s tokens are the stylesheet’s', (theme, scope) => {
    for (const [name, value] of Object.entries(TOKENS[theme])) {
      /** `--border-light` and the grounds are the only ones a theme overrides; the light ones are `html`'s. */
      expect(token(scope, name)).toBe(value);
    }
  });

  it('its insets are PAGE_FRAME_FULL’s, with no width cap, and its wide breakpoint is md', () => {
    const shell = fs.readFileSync(path.join(CLIENT, 'components/PageShell/PageShell.tsx'), 'utf8');
    const frame = /export const PAGE_FRAME_FULL = '([^']+)'/.exec(shell)[1].split(' ');
    expect(frame).toEqual(expect.arrayContaining(['w-full', 'px-4', 'md:px-6']));
    expect(frame.some((name) => name.startsWith('max-w-'))).toBe(false);
    expect(renderShell({ title: 't' })).not.toContain('max-width');
    /** Tailwind's own scale: `px-4` is 16px, `px-6` 24px, `md` 768px. */
    expect(FRAME).toMatchObject({
      sideInset: 16,
      sideInsetWide: 24,
      wideFrom: 768,
    });
    /** The sheet's own padding matches the side inset, and the panel under it uses the same numbers (`px-4 md:px-6`). */
    expect(FRAME.sheetPadding).toBe(FRAME.sideInset);
    expect(FRAME.sheetPaddingWide).toBe(FRAME.sideInsetWide);
    expect(FRAME.radius).toBe(12);
  });
});

describe('the shell', () => {
  it('draws the same sheet for every title, with the nested page as its one child', () => {
    const one = renderShell({ title: 'One', theme: 'light' });
    const two = renderShell({ title: 'Two', theme: 'light' });
    const styles = (html) => /<style>([\s\S]*)<\/style>/.exec(html)[1];
    expect(styles(one)).toBe(styles(two));
    expect(one.match(/<iframe /g)).toHaveLength(1);
    expect(one).toContain('sandbox="allow-scripts allow-popups allow-forms"');
    expect(one).not.toContain('allow-same-origin');
    expect(one).toContain('src="index.html?theme=light"');
  });

  it('puts an artifact’s title in as text, never as markup', () => {
    const html = renderShell({ title: '"><script>alert(1)</script>' });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('follows the system when no theme is named, and names its theme when one is', () => {
    const system = renderShell({ title: 't' });
    expect(system).toContain('<html lang="en">');
    expect(system).toContain('src="index.html"');
    expect(system).toContain('@media (prefers-color-scheme:dark)');
    expect(renderShell({ title: 't', theme: 'dark' })).toContain(
      '<html lang="en" data-theme="dark">',
    );
    /** Anything else is the system's, never a value reflected into the document. */
    expect(themeOf('"><x>')).toBeNull();
    expect(renderShell({ title: 't', theme: '"><x>' })).not.toContain('<x>');
  });
});

describe('the margin rule put into a page', () => {
  const inject = (html, theme) =>
    injectReset(Buffer.from(html, 'latin1'), theme).toString('latin1');
  /** The margin rule, then the script that posts the page's height (LOR-878). */
  const RULE = `<style data-artifact-frame>html,body{margin:0!important}html{color-scheme:light dark}</style><script data-artifact-frame>${MEASURE_SCRIPT}</script>`;

  it('goes after the doctype and never before it, or the page falls into quirks mode', () => {
    const out = inject('<!DOCTYPE html><title>x</title><p>a</p>');
    expect(out).toBe(`<!DOCTYPE html>${RULE}<title>x</title><p>a</p>`);
    expect(out.startsWith('<!DOCTYPE')).toBe(true);
  });

  it('goes inside the head, after the attributes of html and head, whatever they hold', () => {
    const out = inject(
      '<!doctype html>\n<html lang="en" data-x=">"><head data-y=\'>\'><meta charset="utf-8"></head><body></body></html>',
    );
    expect(out).toBe(
      `<!doctype html>\n<html lang="en" data-x=">"><head data-y='>'>${RULE}<meta charset="utf-8"></head><body></body></html>`,
    );
  });

  it('goes after html when the page has no head, and at the start when it has neither', () => {
    expect(inject('<!doctype html><html><body>x</body></html>')).toBe(
      `<!doctype html><html>${RULE}<body>x</body></html>`,
    );
    expect(inject('<p>fragment</p>')).toBe(`${RULE}<p>fragment</p>`);
  });

  it('is not fooled by a header element, a comment that mentions a head, or a byte order mark', () => {
    expect(inject('<!doctype html><header>h</header>')).toBe(
      `<!doctype html>${RULE}<header>h</header>`,
    );
    expect(inject('<!-- <head> --><!doctype html><head></head>')).toBe(
      `<!-- <head> --><!doctype html><head>${RULE}</head>`,
    );
    const bom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('<!doctype html><p>x</p>'),
    ]);
    expect(injectReset(bom).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(injectReset(bom).toString('utf8')).toContain('<!doctype html><style');
  });

  it('leaves every other byte alone, whatever the encoding, and a UTF-16 page as it is', () => {
    const latin = Buffer.concat([
      Buffer.from('<!doctype html><p>caf'),
      Buffer.from([0xe9]),
      Buffer.from('</p>'),
    ]);
    const out = injectReset(latin);
    expect(out.subarray(out.length - 5)).toEqual(Buffer.from([0xe9, 0x3c, 0x2f, 0x70, 0x3e]));
    const utf16 = Buffer.from([0xff, 0xfe, 0x3c, 0x00, 0x70, 0x00]);
    expect(injectReset(utf16)).toBe(utf16);
  });

  it('asks for the theme’s colour scheme only when one was named', () => {
    expect(inject('<p>x</p>', 'dark')).toContain('html{color-scheme:dark}');
    expect(inject('<p>x</p>', 'sepia')).toContain('html{color-scheme:light dark}');
  });
});
