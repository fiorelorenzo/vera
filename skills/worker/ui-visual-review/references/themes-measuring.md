# Two darks, and measuring a claim instead of asserting it

Reference half of `skill://ui-visual-review`.

## The two darks: why a correct-looking dark shot can exercise no `dark:` utility

An emulated colour scheme sets the media preference, which is not always what makes an app dark. A
Tailwind 4 app that toggles a class or an attribute declares a custom variant for it, and the variant
matches that selector and nothing else:

```css
@custom-variant dark (&:where([data-theme='dark'], [data-theme='dark'] *));
```

Such an app usually also wires the palette tokens a second time under
`@media (prefers-color-scheme: dark)`, so that "match system" is genuinely dark. The result is two darks
with identical custom properties, and every `dark:` utility live in one and inert in the other. A shot
taken with the emulated media preference only ever takes the media path, so it can be correctly dark, look
right, and have exercised none of the `dark:` utilities in the codebase: 29 of them across every input,
textarea and select in one measured app, including the invalid-state ring, plus one `serious` contrast
failure that only the other dark reports.

## The other half: a "light" run that never renders light

Same cause, opposite direction, and the more common one in a component-library app. An app whose theme is
a class on `<html>` with an explicit default (a mode-watcher component with `defaultMode="dark"`,
`@custom-variant dark (&:is(.dark *))`) ignores the media preference entirely: the light run comes back
dark, identical to the dark run, and a light-theme defect cannot appear in either shot. Measured on one
app: a light-and-dark run produced six files and two axe reports that were the same palette twice,
reporting one contrast failure. Removing the class in the page reported eleven, all in surfaces that had
never been rendered light.

The cheap fix is a post-load script, since the class is what selects the tokens (run the same shot with
`document.documentElement.classList.remove('dark')` after load).

Sanity check before believing either run: two shots whose backgrounds are the same colour mean one theme
was never exercised. Compare `getComputedStyle(document.body).backgroundColor` in each; if they match,
find the app's own switch (class, `data-theme`, cookie, localStorage) and drive that.

## Check which dark you are in

```js
// null under match-system dark, 'dark' under a chosen theme; the tokens match either way
document.documentElement.getAttribute('data-theme');
getComputedStyle(document.querySelector('input')).backgroundColor; // this is what differs
```

Grep for `@custom-variant dark` (or `darkMode:` in a v3 config) once, then pass the app's own theme cookie
alongside the emulated dark for the second run, and audit both when they differ.

## Measuring a claim about two elements, and a claim about two options

**Diff every computed property, not the one you suspect.** Reading the property you came for answers a
smaller question than the one worth asking: "the tint changed on hover" is a defect report, "the current
row is identical to a non-current row on all 340 computed properties" is the reason it matters, and only
the second tells you whether any signal survives. Build the whole map on both elements
(`for (const p of cs) out[p] = cs.getPropertyValue(p)`) and compare. An empty diff is a much stronger
finding than a changed value, and it is cheap.

**When the deliverable is a choice rather than a fix, every rejected option needs a measurement, not a
preference.**

- **A new hover affordance that reuses the focus token is a collision.** Drive a real keyboard focus onto
  the same element and put the two renders side by side; if they differ only by a pixel and
  inside-versus-outside, hover is now impersonating focus. Grep for the variant first (`hover:ring`
  appearing nowhere in a codebase means a hover ring is a new vocabulary, not a reuse of one).
- **The dark palette is where a "quiet" option dies, so measure it there.** A 1px hairline in a neutral
  line token inside a tinted fill measured 1.44:1 in light and 1.21:1 in dark, which is less than the
  difference it was introduced to compensate for. A feedback signal fainter than the signal it replaces
  is not a signal, and light-only judgement would have shipped it.

**Re-capture the baseline after any durable edit.** A "write variant, render, restore baseline" loop
restores from a string captured earlier, so an edit made after that capture is silently reverted by the
next restore, and the symptom is `git status` showing one changed file where two were expected. Land the
durable edit after the loop, or re-read the baseline into the variable first.
