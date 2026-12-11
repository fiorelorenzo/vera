/**
 * Product patch: the one standard frame around every artifact (LOR-758, docs/design/brief-artifact-frame.md, docs/fork.md,
 * "The artifacts page").
 *
 * An artifact is a page an agent wrote, so its margins, width and background are its own. The frame is a small shell document the
 * route serves at `/view/<ticket>/`: a sheet (a hairline box with a radius, the same inset on every page) whose one child is the
 * agent's page in a nested iframe with the same sandbox. Opening an artifact in its own tab shows the same shell, so the frame is
 * not something only the head draws.
 *
 * What the frame controls is what is around the page: the padding, the width, the ground, the sheet. It also zeroes the margin of the
 * page's own `html` and `body` (`injectReset`), because a margin the agent put there sits inside the page's own document, where only
 * that document can change it. What the page paints inside the sheet stays the agent's.
 *
 * The sheet is as tall as the page, so the head's page is what scrolls (LOR-878). The page has an opaque origin, so only the page can
 * measure itself: `injectReset` adds a small script that posts the page's height to the top window, and nothing else. The head
 * accepts it only from the shell's one child frame. A page that cannot run it (a UTF-16 page, or a policy of its own that refuses
 * inline script) keeps a sheet that fills the height and scrolls inside.
 *
 * The shell is a second document with its own copy of the head's tokens (it cannot read the head's stylesheet): a spec compares them
 * with `packages/client/src/theme/defaults.css` and the inset with `PAGE_FRAME_FULL` so a change on either side cannot drift unseen.
 */

/** The head's tokens the shell uses, as the `r g b` triplets `packages/client/src/theme/defaults.css` holds, per theme. */
const TOKENS = Object.freeze({
  light: Object.freeze({
    presentation: '255 255 255',
    'surface-primary': '255 255 255',
    'border-light': '227 227 227',
  }),
  dark: Object.freeze({
    presentation: '33 33 33',
    'surface-primary': '13 13 13',
    'border-light': '33 33 33',
  }),
});

/** `PAGE_FRAME_FULL`'s numbers (`w-full px-4 md:px-6`, no width cap: LOR-878) and the sheet's own, in px. */
const FRAME = Object.freeze({
  sideInset: 16,
  sideInsetWide: 24,
  topInset: 20,
  topInsetWide: 24,
  sheetPadding: 16,
  sheetPaddingWide: 24,
  radius: 12,
  /** `md`, where the head's frame widens its insets. */
  wideFrom: 768,
});

const THEMES = Object.freeze(['light', 'dark']);
/** `'light'` or `'dark'` for a request that names one, else `null`: the shell then follows the system. */
const themeOf = (value) => (typeof value === 'string' && THEMES.includes(value) ? value : null);

/** The `color-scheme` a theme asks the browser for: the shell's own, the nested frame's, and the page's root. */
const schemeOf = (theme) => theme ?? 'light dark';

const escapeHtml = (text) =>
  String(text).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

const tokenBlock = (theme) =>
  Object.entries(TOKENS[theme])
    .map(([name, value]) => `--${name}:${value}`)
    .join(';');

const px = (n) => `${n}px`;

function shellStyles() {
  const { sideInset, sideInsetWide, topInset, topInsetWide, sheetPadding, sheetPaddingWide } =
    FRAME;
  return [
    `:root{${tokenBlock('light')};color-scheme:light dark}`,
    `@media (prefers-color-scheme:dark){:root:not([data-theme]){${tokenBlock('dark')}}}`,
    `:root[data-theme=light]{color-scheme:light}`,
    `:root[data-theme=dark]{${tokenBlock('dark')};color-scheme:dark}`,
    `html,body{margin:0;height:100%}`,
    `html{background:rgb(var(--presentation))}`,
    `body{display:flex;min-width:0;background:rgb(var(--presentation))}`,
    `.frame{box-sizing:border-box;display:flex;flex:1;min-width:0;width:100%;padding:${px(topInset)} ${px(sideInset)}}`,
    `.sheet{box-sizing:border-box;display:flex;flex:1;min-width:0;min-height:0;padding:${px(sheetPadding)};border:1px solid rgb(var(--border-light));border-radius:${px(FRAME.radius)};background:rgb(var(--surface-primary))}`,
    `iframe{display:block;flex:1;width:100%;min-width:0;min-height:0;border:0;background:transparent}`,
    `@media (min-width:${FRAME.wideFrom}px){.frame{padding:${px(topInsetWide)} ${px(sideInsetWide)}}.sheet{padding:${px(sheetPaddingWide)}}}`,
  ].join('\n');
}

/** The sandbox of the nested frame: the route's own policy, and no `allow-same-origin`, as for the head's frame. */
const NESTED_SANDBOX = 'allow-scripts allow-popups allow-forms';

/**
 * The shell document for one artifact.
 * @param {object} opts
 * @param {string} opts.title the artifact's title, for the tab and the frame's accessible name
 * @param {string | null} [opts.theme] `light`, `dark`, or null to follow the system
 */
function renderShell({ title, theme = null }) {
  const chosen = themeOf(theme);
  const text = escapeHtml(String(title ?? '').slice(0, 200));
  const src = `index.html${chosen == null ? '' : `?theme=${chosen}`}`;
  return [
    '<!doctype html>',
    `<html lang="en"${chosen == null ? '' : ` data-theme="${chosen}"`}>`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    `<title>${text}</title>`,
    `<style>${shellStyles()}</style>`,
    '</head>',
    '<body>',
    '<main class="frame"><div class="sheet">',
    `<iframe title="${text}" src="${src}" sandbox="${NESTED_SANDBOX}" referrerpolicy="no-referrer" style="color-scheme:${schemeOf(chosen)}"></iframe>`,
    '</div></main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** A start tag named `name`, with attributes that may hold a `>` inside quotes: `<html lang="en">`, never `<header>`. */
const startTag = (name) => new RegExp(`^<${name}(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^'">])*>`, 'i');
const COMMENT = /^<!--[\s\S]*?-->/;
const DOCTYPE = /^<!doctype[^>]*>/i;
const SPACE = /^\s+/;
const UTF8_BOM = '\u00ef\u00bb\u00bf';

/** Where in `html` a new rule can go first without changing how the browser parses the page: after what has to stay first. */
function injectionPoint(html) {
  /** The text is the page's bytes read as latin1 (one char a byte), so an index here is the same index in the bytes. */
  let at = html.startsWith(UTF8_BOM) ? UTF8_BOM.length : 0;
  const skip = (pattern) => {
    const match = pattern.exec(html.slice(at));
    if (match == null) {
      return false;
    }
    at += match[0].length;
    return true;
  };
  const skipFiller = () => {
    while (skip(SPACE) || skip(COMMENT)) {
      /** Whitespace and comments before the first tag. */
    }
  };
  skipFiller();
  if (skip(DOCTYPE)) {
    skipFiller();
  }
  const start = at;
  if (skip(startTag('html'))) {
    skipFiller();
    /** With no `<head>` after `<html>` the rule goes where the parser will start the head it makes. */
    skip(startTag('head'));
    return at;
  }
  return skip(startTag('head')) ? at : start;
}

/** Whether `bytes` start with a UTF-16 byte order mark: the page is not ASCII-compatible text and cannot be scanned for tags. */
const isUtf16 = (bytes) =>
  bytes.length >= 2 &&
  ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));

/**
 * What the page posts to the top window, and nothing else: `{ artifactFrame: 'height', height }`, the page's height in CSS px,
 * rounded up, each time it changes (a `ResizeObserver` on the root and the body, one post per frame). The height is where the
 * `body` ends, or its content when that overflows it, and the document's own overflow when something sits outside the body (an
 * element positioned against the root). It is never the root's box: a page that sets `html { height: 100% }` would otherwise
 * report its frame's height and the sheet could never shrink to it. The target is `*` because the page's origin is opaque and the
 * message holds no data of the page's.
 */
const HEIGHT_MESSAGE = 'height';
const MEASURE_SCRIPT = [
  '(()=>{',
  'let last=-1,queued=false;',
  'const send=()=>{queued=false;const d=document.documentElement,b=document.body;if(!d)return;',
  'let h=b?Math.max(b.getBoundingClientRect().bottom+window.scrollY,b.scrollHeight>b.clientHeight+1?b.scrollHeight:0):d.getBoundingClientRect().height;',
  'if(d.scrollHeight>d.clientHeight+1)h=Math.max(h,d.scrollHeight);',
  'h=Math.ceil(h);if(h===last)return;last=h;',
  `try{window.top.postMessage({artifactFrame:'${HEIGHT_MESSAGE}',height:h},'*')}catch(e){}};`,
  'const queue=()=>{if(!queued){queued=true;requestAnimationFrame(send)}};',
  'const start=()=>{try{const o=new ResizeObserver(queue);o.observe(document.documentElement);if(document.body)o.observe(document.body)}catch(e){}queue()};',
  "if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);else start();",
  "addEventListener('load',queue)",
  '})()',
].join('');

/**
 * The page `html` (its bytes) with one `<style>` and one `<script>` added at the start of its head, after the doctype and never before
 * it (a rule above the doctype would put the page in quirks mode): the page's own `html` and `body` margin is zeroed (important, since
 * the page's own rule would otherwise win by coming later) and, for a request that names a theme, the page's `color-scheme` is that
 * theme's, which the page's own CSS overrides (it comes later, without `!important`); the script is `MEASURE_SCRIPT`. The rest of the
 * bytes are untouched whatever their encoding; a UTF-16 page is returned as it is.
 * @param {Buffer} html
 * @param {string | null} [theme]
 * @returns {Buffer}
 */
function injectReset(html, theme = null) {
  if (isUtf16(html)) {
    return html;
  }
  const rule = `html,body{margin:0!important}html{color-scheme:${schemeOf(themeOf(theme))}}`;
  const at = injectionPoint(html.toString('latin1'));
  return Buffer.concat([
    html.subarray(0, at),
    Buffer.from(
      `<style data-artifact-frame>${rule}</style><script data-artifact-frame>${MEASURE_SCRIPT}</script>`,
    ),
    html.subarray(at),
  ]);
}

module.exports = {
  FRAME,
  TOKENS,
  NESTED_SANDBOX,
  HEIGHT_MESSAGE,
  MEASURE_SCRIPT,
  themeOf,
  renderShell,
  injectReset,
  injectionPoint,
};
