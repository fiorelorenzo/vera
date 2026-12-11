# The decisions file and what a repo owes this pipeline

Reference half of `skill://publishing-artifacts`.

## The decisions file

One per repo, in the repo, terse: one row per decision, `| ID | Round | Question | Answer | Rule it
creates |`, newest last. The last column is usually empty and is the only part binding on an
implementer: it is filled when a decision produced something a component can violate (for
instance "a raw hex in a component is a violated rule"). Prose belongs under the table. A decision
moves by editing its row and saying so on the issues it blocks, never by being settled quietly in
a component. Its default path is `docs/design/DECISIONS.md`; the repo's `AGENTS.md` says where it
is if it differs. Name it as "the repo's decisions file" everywhere else.

## What a repo owes this pipeline, in its own `AGENTS.md`

The dev command and port to render against, where the token layer lives, whether there is a
gallery route that renders every component in every state, whether the product implements dark
mode at all, and the path of its decisions file. Those five facts are what an agent otherwise
re-derives on every task. If one is missing, add it to `AGENTS.md` in the change you are making.
