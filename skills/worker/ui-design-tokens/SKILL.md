---
name: ui-design-tokens
description: Use when writing or reviewing CSS, a Tailwind theme or React Native styles, especially when about to type a raw hex, px, rem or shadow value, and when a repo needs a token layer, a contrast check, or the same design values shared between web and mobile.
metadata:
  audience: worker
---

# The token layer is the source of truth

Every colour, space, radius, shadow and type value in a component references a named token. A raw
value in a component is a defect even when it looks right: it is how a design system drifts into forty
greys nobody chose. Value-level rule, any surface, any edit size; whether the surface should exist or
change structurally is the separate `skill://ui-brief-first` gate.

If a value you need does not exist as a token, add it to the token layer first, with a name that says
its role (`--color-surface-raised`, not `--grey-3`), then reference it. Extend the layer the repo has;
a second token system next to an existing one is worse than one bad one.

## Find the truth before writing anything

```bash
grep -rn "@theme" src                      # Tailwind v4 keeps tokens in CSS
grep -rEn "#[0-9a-fA-F]{3,8}\b" <components dir>        # raw hex in components = the audit
grep -rEn ":\s*[0-9]+(\.[0-9]+)?px" <components dir>
```

To see what the running page actually resolves, read the custom properties in a browser:
`getComputedStyle(document.documentElement).getPropertyValue('--color-x')`, or dump every `:root`
property. If the installation provides a screenshot tool with a tokens mode, it does exactly that.

**Tailwind v4 removed `resolveConfig()`.** Tokens live in CSS under `@theme { --color-x: ... }` and
compile to `:root` custom properties. Do not look for `tailwind.config.js` in a v4 repo and do not
reintroduce one.

## Deleting a token: grep cannot prove it is unused

**To prove a token is dead, compile the stylesheet with and without it and diff the output. A grep for
`var(--token)` returning nothing proves nothing.** Two ways a token is consumed with no `var()` anywhere
in the repo: an `@theme` entry becomes utility class names (`--color-primary` becomes
`bg-primary`, `text-primary`, `ring-primary`), and some Tailwind v4 utilities read a token directly (the
bare `rounded` utility resolves `--radius`, while the `--radius-*` scale serves `rounded-sm`, `md`, `lg`).
A sweep of zero-`var()` tokens that deletes `--radius` silently retunes every bare `rounded` element to
Tailwind's own default.

**Use the repo's own plugin, and make the harness prove itself before you trust a diff.** A hand-rolled
`compile()` call from the `tailwindcss` package can emit two class selectors and still produce a clean,
plausible, worthless diff: "zero utility rules changed" read off a sheet that contained no utilities.
Compile through `@tailwindcss/postcss`, the plugin the framework already runs, which scans content
from the stylesheet's path:

```js
const postcss = require('postcss'), tailwind = require('@tailwindcss/postcss');
const out = (await postcss([tailwind()]).process(css, { from: resolve(cssPath) })).css;
// GATE: a harness that emits no utilities proves nothing. Assert, then trust.
for (const s of ['.flex', '.bg-card', '.rounded-lg']) if (!out.includes(`${s} {`)) throw 0;
```

Two traps in reading that output: v4 pretty-prints (`.flex {`, brace not adjacent, so a `(?=\{)`
lookahead matches nothing), and the historical stylesheet must be compiled from inside the repo (a
probe file next to the real one), never from a temp directory, or content detection scans the wrong
tree. Reading the resolved properties in the browser is the cheaper first look, but only the diff
distinguishes "declared and unreferenced" from "referenced by a utility you did not think of".

**On a multi-repo design system, deadness is a platform measurement taken on the value.** A token with
zero consumers in the repo that declares it can have call sites in a sibling repo that expresses the
same palette as JS objects under different names (`--brand-primary-pressed`, `actions.primaryPressed`,
`bg-actions-primaryPressed`). Grep the hex, not the name.

## A gallery route

A repo with a route that renders every component in every state gets visual review for free; one
without makes every review a scavenger hunt. Look for the existing one before adding a second (the name
varies, and the repo's `AGENTS.md` says which it has under its design section). When a repo has more
than a handful of components and no gallery, adding one is the highest-leverage design chore available.

A token layer is best proved by tests: interface tokens in one CSS file (spacing, type scale, radius,
elevation, primary, focus ring, light and dark authored as two designed sets, never one mechanical
inversion); a palette kept in CSS and in TypeScript on purpose, with a test that parses the CSS `:root`
block and asserts it equals the TypeScript object exactly, so a token added on one side fails a test.

## Web and mobile from one source

Only when a repo genuinely has both surfaces. A `design-tokens` package holds the canonical values;
the web side imports the generated CSS custom properties, the React Native side the generated TS
object. If it needs a build step, `style-dictionary` v5 reads DTCG `.tokens.json` and emits
`css/variables` plus `javascript/es6` and `typescript/esm-declarations` from one file. For a
single-surface repo this is ceremony: a plain `tokens.css` plus a typed accessor is enough, so do not
install a token pipeline to serve one app.

## Contrast is a test, not an opinion

- Gate: an axe run failing on `serious` fails any WCAG AA contrast violation (`color-contrast`;
  `color-contrast-enhanced` is the AAA rule). `skill://ui-visual-review` covers how to run it.
- In unit tests compute it: `colorjs.io` gives WCAG 2 and APCA (`bg.contrast(fg, 'APCA')`, target
  Lc 60 or more for body text), `culori` gives OKLCH manipulation for generating ramps. Prefer them to
  hand-rolled formulas.
- A palette is not done when the accent looks nice. It is done when the pale surface plus its text tone
  passes on both themes.

## Anti-patterns

| Pattern | Why it is wrong | Instead |
| --- | --- | --- |
| `color: #857a6a` in a component | Invisible drift; no theme can follow it | `var(--color-text-muted)` |
| `padding: 13px` | Off-grid; nothing else in the app agrees | the spacing scale (4/8-pt) |
| A second accent hue "for this one badge" | Two accents is the fastest un-designed tell | weight, position, or grey |
| Dark theme as `filter: invert()` or an inverted ramp | Greys go right, everything else goes wrong | author dark as its own set |
| `box-shadow: 0 4px 12px rgba(0,0,0,.3)` | One hard shadow reads cheap | layered shadows at most 8% alpha, one light direction |
| A token named `--blue-500` used for a warning | Names must carry role, not appearance | `--color-warning-surface` |
