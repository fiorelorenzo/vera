# ARIA state properties: what the tree and axe cannot see

Reference half of `skill://ui-visual-review`. Read it when a claim depends on what a screen reader
announces for an `aria-*` state property.

## The tree a browser driver hands you is not the one a screen reader reads

For state properties the difference is total. `aria-current` is absent from the CDP accessibility tree
entirely: with `--force-renderer-accessibility` and every AX mode on, four links spelling `page`, `true`,
`location` and nothing serialise to `Accessibility.getFullAXTree` nodes that differ only by their
accessible name, so an aria snapshot, an observation and `page.accessibility.snapshot()` all report the
four as identical.

axe cannot see it either, and that is not a gap in a ruleset but the absence of the rule: axe-core 4.13
returns byte-identical violations and incompletes with `aria-current="page"` and with
`aria-current="true"` on the same element, and no rule in `axe.getRules()` mentions "current". A value
that lies (an `aria-current` on a link whose href is somewhere else) passes every gate the skill
otherwise recommends.

**The class is every `aria-*` state property, and on `aria-sort` the gate covers exactly half of it.**
A wrong value is invisible to axe the same way, but the attribute on the wrong element fires
`aria-allowed-attr` at critical, since `aria-sort` is only allowed on `columnheader` and `rowheader`.
A test pinning placement duplicates the gate; only the platform tree checks what is announced.

| injected | axe |
| --- | --- |
| `aria-current="page"` vs `"true"` on the same element | byte-identical, no rule mentions "current" |
| `aria-sort` inverted against the real order | no violations |
| `aria-sort="ascending"` on all five headers at once | no violations |
| `aria-sort` moved onto the `<a>` inside the `<th>` | `aria-allowed-attr`, critical |

## Reading the platform tree (AT-SPI2 on Linux)

The platform accessibility API carries the attribute under the name IAccessible2 uses on Windows, so it
is also what screen readers turn into speech. Setup, once per run, on a Debian-family box with
`at-spi2-core` and `python3-pyatspi` installed:

```bash
export DISPLAY=:99; Xvfb :99 -screen 0 1440x900x24 &      # a real windowed Chrome, not headless
eval "$(dbus-launch --sh-syntax)"                          # its own session bus
/usr/libexec/at-spi-bus-launcher --launch-immediately &
# Chromium's accessibility bridge only registers when the bus says accessibility is on; without
# these two the desktop lists no application at all, which reads as a broken script:
busctl --user --address="$DBUS_SESSION_BUS_ADDRESS" set-property org.a11y.Bus /org/a11y/bus \
  org.a11y.Status IsEnabled b true
busctl --user --address="$DBUS_SESSION_BUS_ADDRESS" set-property org.a11y.Bus /org/a11y/bus \
  org.a11y.Status ScreenReaderEnabled b true
/usr/libexec/at-spi2-registryd &
google-chrome --no-sandbox --disable-gpu --force-renderer-accessibility \
  --remote-debugging-port=9724 --user-data-dir=<scratch profile> about:blank &
```

Drive the page over CDP on that port. Node 22 has a global `WebSocket`, so a dependency-free script can
call `Network.setCookie` then `Page.navigate`. For an auth-gated route on an IP host, CDP's
`Network.setCookie` with a `url` is what works; puppeteer's own `setCookie` silently does nothing on a
browser spawned this way.

`pyatspi.Registry.getDesktop(0)`, walk to the `document web` node, and read `getAttributes()` on the
element that carries the claim. `aria-current` arrives as `current`, `aria-sort` as `sort`.
`queryHyperlink().getURI(0)` gives a link's real destination; printing the claim and the destination side
by side turns "the attribute is wrong" into evidence.

Four traps, each producing a clean-looking empty or wrong answer:

- **The document URL is `queryDocument().getAttributeValue('URI')`.** The `doc-url` object attribute is
  empty, so filtering documents on it silently drops every one.
- **`pyatspi` 2.46 exposes `getChildAtIndex`, not `getChildAt`.** A walk copied from older examples dies
  on the first node.
- **Collect the nodes you measure from inside the region under test.** Walking the whole document for
  `link` nodes lets the shell's own nav stand in for the table rows whose order you are proving, and a
  table's first row is the header row.
- **An absent attribute does not mean nobody wrote one.** Chrome drops ARIA properties set to their
  default: `aria-sort="none"` produces no `sort` attribute, so `none` and omitted are byte-identical to
  a screen reader. Do not read absence as "the author forgot", and do not write an explicit default
  expecting it to announce anything.

`chrome://accessibility` is the tempting shortcut and does not work from an agent: in a CDP-spawned Chrome
its page list only ever contains itself, and in a shared browser the per-page toggles are
`aria-disabled` and the global checkboxes revert before the tree request lands, so the dump comes back
as `-`.
