---
name: publishing-artifacts
description: Use when the owner has to look at something, with or without a decision to make (a UI option, a mockup, an option sheet, a diagram, a flow), when an HTML artifact is to be published, listed or closed, or when a design decision has to be recorded as a row in the repo's decisions file.
metadata:
  audience: shared
---

# Publishing artifacts: show it, record the answer, close it

The drawing is an artifact the owner opens in the head's Artifacts page, the answer is written
where the decision belongs, and the artifact is deleted once it is. An artifact is evidence while
a decision is open and gone afterwards, never a source of truth: it has no history, and nothing can
be implemented from a picture alone.

Whether a surface needs a picture is decided before this skill (for a UI, ui-brief-first): a picture
if the owner would answer differently after seeing it, a row if there is nothing to draw.

## Artifact or a row

| What the owner has to decide | Where it goes |
| --- | --- |
| a surface, layout or flow to look at (a new page, a redesign, two structures to compare, a diagram of a process) | an artifact, then a row once they answer |
| a rule with nothing to draw (a naming convention, a data rule, something a component can violate) | straight into the repo's decisions file, no artifact |
| a small fix inside an existing surface | neither: change it and report with a render of the real surface |

## Drawing one

- **One self-contained HTML file**, plus assets it references by relative path (images, css, a
  `sheet.png`). Inline CSS and SVG, no CDN, no web font download, no script that fetches
  anything: the page must render offline. The service only warns about an external URL, but the page is
  shown in a sandboxed frame without `allow-same-origin`, so anything that needs the network or
  storage will not work there anyway.
- **The product's own tokens, not invented ones.** Read the repo's token layer and copy its real
  colour, type, radius, spacing and motion values into the page's `:root`, so every option is
  drawn on what would ship. A page in generic grey is a drawing of nothing.
- **Every option defensible.** A strawman makes the answer worthless. Label them A and B (C only
  when a third is really different), draw them at the same scale, and put one line under each:
  what it optimises and what it costs.
- **A one-letter answer, when something has to be decided.** End the page with the question, your
  recommendation in one sentence with its reason, and nothing else to decide; a paragraph of answer
  means two questions. A page that only shows something (a mockup, a report) asks nothing.
- **Every decision goes in `questions`; the page never draws option buttons, an answer field, a form or a submit.** The head draws
  the questions in one card over the page, and a control inside the page posts nowhere. Options may still be pictures to compare.
- **The page fills the frame the head draws around it**: one sheet with the same padding, width and ground for every artifact, light
  and dark, with the page's own `html` and `body` margin zeroed. No outer padding or margin on `body`, no page-level width cap. Paint
  a background and a text colour together, or neither: a page that sets only a dark text colour is unreadable in dark.
- A choice with many dimensions (a scale, palette ramps) can be an interactive page whose output
  names only the non-default values.

## Publishing

The artifacts service is the only writer of the store; every client goes through it. Use
whichever of these the session has, in this order:

1. **The MCP tools** `publish_artifact`, `list_artifacts`, `get_artifact`, `close_artifact`
   (the head's chat voice has them when its tenant mounts the `artifacts` server; an agent has them
   when its agent config mounts it). `publish_artifact` takes `slug`, `title`, `project`, `html` and a
   `question` caption or `questions` (both optional), and optionally `expiresInDays`, `by`, `files`, `sheet`,
   `replace`, `thumbnail`.
2. **The HTTP API** on the loopback address the artifacts service listens on, with the bearer key
   file the installation names: `POST /artifacts` with the same fields, `GET /artifacts`,
   `GET /artifacts/<slug>` (one artifact with its questions and answers, what `get_artifact` reads),
   `GET /artifacts/<slug>/thumb`, `POST /artifacts/<slug>/close`. `docs/servers/artifacts.md` in
   the assistant repo has the full contract.
3. **A command-line client** the installation may provide on top of that API. It is the same
   service, not a second store.

If none answers, the service is not running or not mounted: say so and stop. Never write the
artifacts directory by hand, and never serve a page from a listener of your own.

The limits the service enforces (slug, field lengths, files, thumbnail): `skill://publishing-artifacts/references/service-limits.md`.

**Look before you send the link.** Render the page yourself at 390px and 1440px before publishing;
afterwards read `warnings` in the answer. A blank thumbnail or a thumbnail warning means the page
did not render. You notify no one: the head pushes it once.

Only the owner shares an artifact, from the viewer: there is no tool for it, so never share one or ask someone to.

When you asked, send exactly this and stop (a showcase: the link and one line): the link, one line per option (what it optimises, what it costs),
your recommendation in one sentence, the question as a single letter. An agent whose run depends
on the answer puts those four things into its question to the owner (the ask channel its dispatch
prompt names) instead of a free-form message, so the answer unblocks the run.

### Questions

Ask only when something has to be decided; a pure showcase has no `questions`. Put what you need back in
`questions` (up to 6, each `{ text }` plus `options` for a choice), not in chat and not as buttons in
the page; `optional: true` marks one the person may skip. The answers are posted into your conversation
when every question is answered, or when the person sends what they have once the required ones are
in: read them with `get_artifact` first, which shows which optional ones were skipped.

## Recording the answer, then closing

When the owner answers, write the decision where it belongs in the same turn:

| The decision is about | It goes in |
| --- | --- |
| a repo's UI or UX | one row of that repo's decisions file |
| the work around a project (scope, order, a trade-off) | a comment on the tracker issue it blocks |
| a preference that holds beyond this project | memory, when your session has it; otherwise say so in the report so the head can keep it |

Then `close_artifact` (or `POST /artifacts/<slug>/close`). If the repo wants the picture kept next
to the row, copy the thumbnail to `docs/design/options/<id>.png` in the same change and cite it in
the row; otherwise the row's text is the record. An artifact nobody closes is swept when it expires
(14 days by default; one published with no expiry stays until someone closes it): a backstop, not a
plan. Expiry: `references/expiry.md`.

Nothing confidential is barred from an artifact (it lives on the installation's own box behind the
head's login), but it never goes into a repo, issue or message as a copy: the decision row names the
answer, not the client's data.

## The decisions file

One per repo, in the repo, terse: one row per decision, newest last, and the only column binding on an implementer is the last
(the rule a component can violate). Its default path is `docs/design/DECISIONS.md`; the repo's `AGENTS.md` says where it is if it
differs. Name it as "the repo's decisions file" everywhere else. The row format, how a decision moves, and the five facts a repo
owes this pipeline in its own `AGENTS.md`: `skill://publishing-artifacts/references/decisions-file.md`.

An artifact screenshot is never proof that a surface works; it proves a direction was chosen.
Implement from the decision row and the repo's real tokens, then prove the result with a render
of the running surface (the ui-visual-review skill, for an agent).
