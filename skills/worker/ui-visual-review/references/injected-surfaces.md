# Injected surfaces: shadow DOM, the cascade, and fonts

Reference half of `skill://ui-visual-review`. Read it when building or reviewing UI mounted into a page
you do not own (a browser-extension panel, an embedded widget, anything in a shadow root), or when a
shadow-root surface renders wrong while its DOM tests pass. Every item below was found in a browser
while 13 jsdom tests, a full extension build and a packaged-artifact test all passed.

## The five the browser had to show

- **`:host { all: initial }` isolates nothing inheritable.** The host element lives in the outer
  document, so a page's `* { text-transform: uppercase }` matches it, and in the shadow-including cascade
  an outer-tree declaration beats a `:host` one. Every inherited property the host page sets that way
  (`text-transform`, `letter-spacing`, `word-spacing`, `text-indent`, `font-style`, `white-space`,
  `direction`) reaches through the host into the shadow tree. Put the reset on the outermost element
  inside the shadow root, where nothing outer can outrank it. `all` never touches custom properties, so
  tokens still inherit through it.
- **A component framework's scoped `<style>` block never reaches a shadow root.** A bundler extracts
  a component's styles into a stylesheet the document loads, and a document stylesheet cannot style shadow
  content: the component renders with its scoped classes present and none of their rules applied, which
  looks like a specificity problem and is not one. Put that CSS in the sheet the host actually adopts.
- **`@font-face` declared inside a shadow root is ignored**, because font faces resolve against the
  document. Register the face with `document.fonts.add(new FontFace(...))`, which adds a font to the host
  document without adding a style rule to it.
- **`FontFace.family` returns the serialized name**, so a family containing a space comes back quoted
  (`"Inter Variable"`, not `Inter Variable`). Any dedupe or lookup comparing against the bare name
  silently never matches.
- **A `rem` inside a shadow root resolves against the host document's root element**, never against the
  shadow host, and it is not an inherited property, so no reset can contain it. A page that sizes in rem
  off a reduced root silently rescales your whole surface: a site with `html { font-size: 10px }` (a
  62.5% root, common in design systems that write `1.4rem` for 14px) rendered a `0.84375rem` label at
  8.4px, a `1rem` draft at 10px, a `2.25rem` control row at 22.5px and a `9rem` box at 90px, while the
  same sheet was correct in the extension's own side panel. **A surface adopted into a page you do not
  own sizes in px, `em`, percentages and unitless line-heights only**, including anything derived from a
  token whose own value is in rem (`--radius: 0.625rem` collapsed to 6.25px the same way). Put a build or
  test-time guard on it: a rule written in rem is not a style mistake, it is a length that means something
  else on the host page.
  The fixture below does not catch it by itself: it sets `body { font-size: 19px }`, and `rem` ignores
  `body` entirely, so add `html { font-size: 10px }` to any hostile fixture or the isolation check passes
  while the surface rescales. And a design decision recorded as "16px draft, 13.5px reasoning, 36px
  button" can sit in a decisions file, be implemented in rem, and never once reach a real page: check the
  units, not the intent, when a legibility complaint comes back after a fix.

Two more, neither visible to jsdom: a panel inserted as a sibling inherits its parent's width, not its
anchor's, so an anchored surface spans the viewport until the width is measured from the anchor; and
`chrome?.runtime` does not guard an undeclared identifier, so optional chaining on a missing global throws
a ReferenceError instead of yielding undefined.

## Driving the check when a plain screenshot cannot reach the surface

An extension page, a panel injected into a third-party site, anything needing a real profile: drive Chrome
over CDP directly and assert `getComputedStyle` inside the shadow root rather than eyeballing the
screenshot. Read the computed values and look at the picture: measurements caught three defects and only
the screenshot caught the width one.

A deliberately hostile fixture page is what makes an isolation claim testable at all. A neutral fixture
passes while leaking. The one that worked:

```css
html { font-size: 10px }                                   /* rem bait */
body { font-family: Georgia, serif; font-size: 19px; line-height: 2.4; letter-spacing: .06em; }
*    { text-transform: uppercase; word-spacing: 6px; text-indent: 12px; font-style: italic; }
```

Then assert, from inside the shadow root: `text-transform` is `none`, `letter-spacing` is `normal`, the
font family is yours and not the host's, the type size and line-height are yours, the panel's background
and border resolve to your tokens, `document.head` gained zero stylesheets, and the host page's own
computed font is unchanged. That last one is the half people forget: isolation has two directions.

## Measuring the surface on the page that actually breaks it

A fixture proves isolation; only the real host page proves the units, since the defect is a property of
their root element. The cheapest honest check:

1. Build, then pull the shipped sheet out of the artifact rather than the source, so the thing measured is
   the thing shipped. For a content script the CSS is often a string literal in the bundle: find
   `:root,:host{`, scan back to the opening quote, scan forward to its unescaped partner, unescape.
2. On the host page, `attachShadow`, `new CSSStyleSheet()` plus `replace(sheetText)`,
   `adoptedStyleSheets = [sheet]`, then build the panel's markup and read `getComputedStyle` off each
   part. Print the host page's own `getComputedStyle(document.documentElement).fontSize` in the same
   call: that one number is the whole rem story.
3. Screenshot the viewport with the surface over real content, not cropped to itself. Type size is only
   judgeable next to the page's own text, which is what "too small" always means.

Two traps in that recipe. **A page with a Trusted Types default policy sanitizes
`shadowRoot.innerHTML = '...'` to an empty subtree without throwing**: the sheet applies, the host has its
width, and every `querySelector` returns null, which reads as a broken stylesheet. Build the nodes with
`createElement` and `textContent` instead. And the shadow host is usually `position: fixed` at coordinates
its real mount computes, so set `top` and `left` by hand or the probe renders under the page's own sticky
header.
