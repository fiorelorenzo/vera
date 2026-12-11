# Producing a before-and-after pair, and getting it seen

Reference half of `skill://ui-visual-review`.

## The before-shot: a worktree on the base ref

A before-shot comes from a checkout of the base ref, never from reverting the file in your own tree: a
sibling agent or a running suite sees that edit.

```bash
git worktree add --detach <scratch>/<task>-before origin/<base>
ln -s <your checkout>/node_modules <scratch>/<task>-before/node_modules
# drop the same render harness in, capture, compile the same stylesheet, then:
git worktree remove --force <scratch>/<task>-before
```

The symlink works because the lockfile is the same on both refs, so there is no second install. If the
before-shot is missing because the change already landed in your tree, recover it the same way, from
the base ref, rather than reconstructing it from memory.

Compose the pair into one image, label both halves, and box what moved. Detecting the changed region
beats guessing at pixel offsets: on a full-width band, the rows whose left-edge pixel is tinted rather
than white are exactly the band.

Keep renders you will still need in an hour in a directory that survives the session (a per-task folder
under the cache directory), not in a scratch directory a cleaner may empty mid-run.

## Getting it onto a screen the owner is looking at

A PNG on disk has been rendered, not shown. A chat markdown image pointing at a local path, a file-open
command of a desktop app, and inline terminal image protocols (sixel, iTerm2) are all routes a headless
session cannot rely on: do not spend a turn rediscovering that. Publish an artifact and say that you did.

Wrap the sheet in a one-image page and publish it through the artifacts service (the
`skill://publishing-artifacts` skill: MCP `publish_artifact`, or the HTTP API). The owner opens it in the
head, on a phone or at a desk, with no address to type and nothing left listening on the box.

```bash
d=<cache>/renders/<task>/artifact && mkdir -p "$d" && cp <cache>/renders/<task>/sheet.png "$d/"
printf '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>render</title><body style="margin:0"><img src="sheet.png" style="max-width:100%%;display:block">' > "$d/index.html"
```

Publish `index.html` as `html` and the sheet as `sheet` (or in `files`), with a slug like
`<project>-<task>-render`, a title saying what the sheet shows and a question saying what the owner should
check. Close it once they have looked; an artifact nobody closes is swept after the retention period.
Do not start a static file server or open a firewall port to show a render.

## Colour only: truecolor half-blocks in a terminal

When the owner is looking at a terminal and the question is only a tint ("is it too red"), two image
rows per character cell, foreground on the upper half block, is enough:

```python
# per cell, at (x, y) and (x, y+1) of an image resized to <cols> wide
f"\x1b[38;2;{tr};{tg};{tb}m\x1b[48;2;{br};{bg};{bb}m\u2580"
```

- **One image pixel per cell horizontally.** A 700px strip at 110 columns proves the tint and the button
  colour and cannot render the copy. Offer it for "is it too red", never for "read this label".
- **Prove the terminal supports colour before trusting the picture**, by printing one truecolor and one
  256-colour swatch above it, and keep a 256-colour fallback (`\x1b[38;5;<n>m`).
- **Reading a terminal back usually strips escape sequences**, so the colour is absent from what an
  agent reads and the bars look grey in a tool result. Judge that the cells are there, and do not claim
  the hue from a read.
