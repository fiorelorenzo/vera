# What the artifacts service enforces

Reference half of `skill://publishing-artifacts`.

Rules the service enforces, so the call does not fail late:

- The slug is lowercase letters, digits and hyphens, 2 to 63 characters, starting with a letter or
  digit (`<project>-<surface>`). Publishing over an existing slug needs `replace: true` and marks it
  unseen again.
- `title` 120 characters, `project` 64, `question` 300, `by` 64, one line each. `files` is
  `[{ path, content }]` for text or `[{ path, contentBase64 }]` for binary, with relative `/`
  separated paths; `index.html` and `artifact.json` are the service's. `sheet` is a base64 PNG
  stored as `sheet.png`. The whole artifact is capped (32 MiB by default, at most 1000 files).
- A `thumb.png` among the files becomes the thumbnail; otherwise the service renders one with
  headless Chrome and says in `warnings` when it could not.
