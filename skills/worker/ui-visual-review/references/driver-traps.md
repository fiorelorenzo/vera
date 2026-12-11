# Driver and state traps, with the measurements behind them

Reference half of `skill://ui-visual-review`. The rules stay in the skill; this file is the evidence
(measured on Chrome 149 with puppeteer and the CDP, still the behaviour to expect until you have shown
otherwise on your own build).

## Three traps that make a state measurement lie

All three read as "the fix works" when nothing was measured.

- **A computed read in the same tick as the state change returns the pre-transition value** on anything
  carrying `transition-colors`. Wait about 300 ms after focusing or hovering, or a genuinely tinted
  element reports `rgba(0, 0, 0, 0)`.
- **Tailwind 4 wraps `hover:` utilities in `@media (hover: hover)`, which headless Chrome does not
  match.** `matchMedia('(hover: hover)').matches` is `false`, so the element matches `:hover` and the
  utility still never applies. `page.emulateMediaFeatures` rejects `hover` (not on puppeteer's list) and
  `Emulation.setEmulatedMedia` did not take either; the launch flag is what works:
  `--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4`.
  With the flag set, CDP `CSS.forcePseudoState` (`{nodeId, forcedPseudoClasses: ['hover']}`) holds the
  state on several elements at once for a screenshot, which a real `hover()` cannot do (one pointer);
  send `[]` to release it.
- **A synthesised key press runs no default browser action, so "the keyboard cannot do it" is the wrong
  conclusion.** puppeteer's `page.keyboard.press('ArrowRight')` dispatches `keyDown`, and Chrome's own
  scroll-the-focused-element handling does not fire for it: a focused `overflow-x:auto` div with 700px of
  scroll left stayed at `scrollLeft` 0 through `press('ArrowRight')`, `press('End')` and a minimal page
  with no app CSS. The same element scrolls to 80 after two CDP `Input.dispatchKeyEvent` calls of
  `type: 'rawKeyDown'` carrying `windowsVirtualKeyCode` and `nativeVirtualKeyCode` (39 for ArrowRight, 37
  for ArrowLeft). Reach for `rawKeyDown` whenever the thing proved is a browser behaviour rather than a
  handler of ours; `End` and `Home` scroll the document vertically, so they prove nothing here. Verify the
  harness on a minimal page first: it separates "our fix does not work" from "the driver does not press
  keys".

## Check the rule really wins

Two same-property utilities at equal specificity (a static `bg-panel-2` beside a Svelte
`class:bg-accent-bg`) are decided by emission order in the generated stylesheet, not by the class
attribute. A variant beside a bare utility is not that tie: `hover:` adds a pseudo-class, so it wins
whenever it applies. That is worse rather than safer when the bare side is a marker that only exists in
one state, because the hover then erases the state instead of temporarily replacing a resting value. The
healthy way round is resting value bare, state marker in the variant. Measure which rule wins before
believing a state is broken.

A driver helper's `screenshot({ path })` may ignore `path` and return the image inline with no file
written. To get a file to compose a pair from, call `page.screenshot({ path })` inside the script.

## Driver limits measured on headless Chrome

A custom desktop-only dropdown has its whole enhanced arm behind
`matchMedia('(hover: hover) and (pointer: fine)')`, and none of the obvious routes to that arm work.

- **Headless Chrome reports `pointer: none` and `hover: none`, unconditionally**, not `pointer: coarse`,
  which matters because a coarse-pointer fallback and a no-pointer fallback can be different code paths.
- **`Emulation.setEmulatedMedia` does not override that feature pair.** Passing
  `features: [{name:'hover',value:'hover'},{name:'pointer',value:'fine'}]` changed nothing, while
  `Emulation.setDeviceMetricsOverride` over the same session demonstrably worked (`window.innerWidth`
  went 1440 to 400). The channel is live and the feature pair is simply not implemented; a run reporting
  "cannot emulate" without that control has not shown which of the two it is.
- **A driver tool's `evaluate` may run in an isolated JS realm.** DOM reads and writes cross the
  boundary, `window.X = ...` does not (confirmed by injecting a real `<script>` tag with CSP bypassed
  whose own global writes were invisible to the next call). Monkey-patching `matchMedia`, or stashing a
  probe on `window`, through such a tool is silently useless.

What worked: a standalone `puppeteer-core` script (same Chrome, same dev server, same session cookie)
patching `window.matchMedia` for that one query in `page.evaluateOnNewDocument` before navigating, then
driving real keys with CDP `Input.dispatchKeyEvent`. It reported `hoverFine: true`, the `role=combobox`
trigger present and the native `<select>` hidden: the check to run before believing anything about the
enhanced arm.

Two smaller ones that read as product defects:

- **A click on a control below the fold can fail** with "the element may be hidden or covered", which
  reads exactly like a disabled or overlaid button. Scroll it into view first
  (`el.scrollIntoView({block:'center'})`), then click.
- **CDP `Input.dispatchMouseEvent` with `type: 'mouseWheel'` can time out** inside a shared browser
  session (`Input.dispatchMouseEvent timed out. Increase the 'protocolTimeout'`), including through
  `page.mouse.wheel`. When the deliverable is which scroller consumes a wheel, the property is usually
  reachability rather than the gesture: drive both scrollers directly (`el.scrollTop = el.scrollHeight`,
  then `window.scrollTo(0, document.documentElement.scrollHeight)`) and measure whether the content in
  question ends up inside the viewport. Take the gesture itself in a standalone script if the chaining
  behaviour is the claim.

Synthetic click versus real mouse sequence: a click helper on a disclosure trigger left the panel
closed, on a component that also closes itself on a window `pointerdown`, while `el.click()` inside
`evaluate` opened it every time. When the two disagree, the component listens to one of the events the
real mouse sequence sends first.

## A clean screenshot can be a stale reading of the clock

A compose form's submit button was disabled and a shot taken a few seconds after load showed three
correctly filled fields, no error text and a grey button. That image sent an investigation into a
phantom "the platform blocks programmatic input" theory for a day. The state depended on a server-side
validation of one field, and after the round trip the same URL rendered a red border, an error icon and
the reason in plain words under the field.

When a state can depend on a network answer, wait on the state and re-shoot (an awaited response, or a
wait on the state itself), then screenshot. Treat a clean image as evidence only when you can name what
made it settle: an awaited request, a rendered error node, a disabled flag read after the awaited
condition.

## Do not scan only ARIA to conclude a UI is silent

The same page carried no `role=alert` and no `aria-invalid`. The message lived in a custom-element leaf
inside a shadow root, styled and visible, and the field's invalid presentation was a border colour.
Searching for the ARIA idioms returned nothing and "no error rendered anywhere" was written down, which
was a statement about the query, not the page.

Scan leaf text across shadow roots before concluding anything is silent:

```js
const walk = (root, hits) => {
  for (const el of root.querySelectorAll('*')) {
    if (el.children.length === 0) {
      const t = (el.textContent || '').trim();
      if (t && PATTERN.test(t)) hits.push({ tag: el.tagName, t, rect: el.getBoundingClientRect() });
    }
    if (el.shadowRoot) walk(el.shadowRoot, hits);
  }
  return hits;
};
```

Leaf-only (`children.length === 0`) keeps ancestors from reporting their descendants' text, and the rect
plus a `getComputedStyle` walk up the ancestor chain answers whether a human actually sees it or the app
merely knows it. A page can also host two unrelated apps in separate shadow roots (a message form and a
chat composer), so "the first `textarea`" or "the field named `message`" can belong to the wrong app:
anchor on the host component you meant and print the shadow-host path with every candidate before acting.
