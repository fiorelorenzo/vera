# Evals: what a page reading must still answer

What the browser tools return to a model is mostly the text of `take_snapshot`. A change that makes that text shorter can lose an
answer: the order of two things, the section one sits in, the address behind a link. This eval asks a real model questions about
invented pages, through the product's own browser stack, and checks the answers by code. Run before and after such a change, it
shows what was lost and what was saved. Everything is in `tools/evals/browser-reading/`.

## Running one

```
node tools/evals/browser-reading/cli.mjs run --out <result.json>
node tools/evals/browser-reading/cli.mjs report <result.json>
node tools/evals/browser-reading/cli.mjs compare <before.json> <after.json>
```

A run needs docker, the browser image of the checkout (`DEFAULT_IMAGE` in `src/browsers/config.mjs`, built from
`deploy/browser-container/`) and `omp`: the model is reached through `omp auth-gateway stdio`, as the planning replay reaches it
([evals-planning-replay.md](evals-planning-replay.md)), on the credentials of whoever runs it. `--model` chooses it
(`anthropic/claude-sonnet-5-6` by default), `--max-input` stops the run once that many input tokens, cached ones too, were read
(the question in flight is dropped and the rest is named as not run), and `--only` takes a page or a question id. Result files
belong outside the repository.

What runs: the invented pages on a loopback port; Chrome and chrome-devtools-mcp from the browser image, in one container that
resolves no name; `guard/mcp-shim.mjs` of this checkout in front of them, so a change to the guard is measured by the same
command; and, for each question, a conversation and a tab of its own. The model's tools are those the server lists through the
shim, with their schemas, so a new argument of `take_snapshot` shows up by itself. `evaluate_script` and `take_screenshot` are
left out because they read the page another way and would answer what a shorter reading lost. So are the tools that neither
read nor use the page at hand (traces, audits, heap snapshots, the console and network lists, opening, closing and resizing
tabs, navigation, uploads, drags, dialogs), so that their definitions are not paid for on every call.

## The questions

Four pages, six questions each: a stock table of 200 lines, a shop of 36 identical cards in six categories, a long article with
numbered contents and in-text links, and a hall's page with two forms, one of them behind a dialog. Each page asks for something
at the top, in the middle, far down, in a link's address, about order or place, and for an action. They are in `pages.mjs`,
where each expected answer is read from the data the page is built of.

An answer is the value on the model's last `ANSWER:` line, matched as a number, as a path, or as a text apart from case, quotes
and a full stop. An action is right only when the page itself saw exactly that: it reports what was clicked or submitted to the
server, and a line flagged too many, a wrong form or nothing at all is wrong whatever the model says. A question that only asks
is wrong if the page was changed, or if the site was asked for anything but that page and its icon: a followed link gives its
address away without the reading. `report` says which of the two it was.

No answer can be given without the page's text: the values asked for are invented or unlikely (a garlic depth no gardener would
guess, a fact under a heading that does not suggest it). A new question keeps to that.

## The baseline

One run on 26 December 2026, `anthropic/claude-sonnet-5-6`, image `vera-browser:158.0.8127.36-mcp1.10.1`, before any change to
how pages are read:

| Page | Right | Tool calls | Input tokens | Output tokens | Characters read |
| --- | --- | --- | --- | --- | --- |
| depot | 6/6 | 7 | 234073 | 738 | 313169 |
| shop | 6/6 | 7 | 133029 | 679 | 160310 |
| garden | 6/6 | 7 | 99230 | 771 | 147404 |
| hall | 6/6 | 9 | 63239 | 974 | 34776 |
| all | 24/24 | 30 | 529571 | 3162 | 655659 |

A second run of the garden and hall pages alone answered all of them again. Characters and tokens move with what the model asks
for: a snapshot with `verbose` is longer, so compare them over a page and not one question.

## Tests

`tools/evals/browser-reading.test.mjs` covers the checker, the summary, the report and the comparison over made-up results. It
needs no model and no Chrome.
