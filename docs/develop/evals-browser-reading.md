# Evals: what a page reading must still answer

What the browser tools return to a model is mostly the text of `take_snapshot`. A change that makes that text shorter can lose an
answer: the order of two things, the section one sits in, the address behind a link. This eval asks a real model questions about
invented pages, through the product's own browser stack, and checks the answers by code. Run before and after such a change, it
shows what was lost and what was saved. Everything is in `tools/evals/browser-reading/`.

## Running one

```
node tools/evals/browser-reading/cli.mjs run --out <result.json> [--reading-limit <characters>]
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

Five pages, six questions each: a stock table of 200 lines, a shop of 36 identical cards in six categories, a long article with
numbered contents and in-text links, a hall's page with two forms, one of them behind a dialog, and a cooperative's handbook of over 100,000 characters in the shortened tree (chapters, lending lists), which is read in parts: four of its answers are in parts a long reading only names. Each page asks for something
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

## The shortened reading

One run on 27 December 2026, the same model, image and questions, with the guard giving the model each tree without what it says twice
([servers/browser.md](servers/browser.md), "The reading the model gets"):

| Page | Right | Tool calls | Input tokens | Output tokens | Characters read |
| --- | --- | --- | --- | --- | --- |
| depot | 6/6 | 7 | 170161 | 708 | 187265 |
| shop | 6/6 | 7 | 92033 | 704 | 83528 |
| garden | 6/6 | 7 | 88531 | 755 | 127269 |
| hall | 6/6 | 9 | 55639 | 987 | 22066 |
| all | 24/24 | 30 | 406364 | 3154 | 420128 |

The characters of the middle question went from 26,476 to 14,851. One snapshot of each page went from 52,189 to 31,205 (depot), 26,476
to 13,756 (shop), 19,433 to 15,449 (garden, which is mostly prose) and 4,677 to 2,900 (hall). The model asked for a `verbose` snapshot
where it did before, which is untouched.

## A long page read in parts

One run on 27 December 2026, the same model and image, with the guard cutting a reading over 40,000 characters into parts
([servers/browser.md](servers/browser.md), "A long page") and offering `within`, `find` and `full` on every page, each a new reading:

| Page | Right | Tool calls | Input tokens | Output tokens | Characters read |
| --- | --- | --- | --- | --- | --- |
| depot | 6/6 | 10 | 144338 | 1343 | 125273 |
| shop | 6/6 | 9 | 75318 | 956 | 38732 |
| garden | 6/6 | 8 | 71786 | 884 | 64769 |
| hall | 6/6 | 10 | 59764 | 1130 | 19509 |
| handbook | 6/6 | 9 | 87312 | 1068 | 58062 |
| all | 30/30 | 46 | 438518 | 5381 | 306345 |

The handbook read whole (`--reading-limit 100000000`, measured with the first version of the parts, which changes nothing of a whole
reading): 6/6, 9 calls, 225088 input tokens, 219588 characters. The four pages under the limit are never cut, and still the model
used `find` on them: 37 calls where the run above had 30, and 351,206 input tokens where it had 406,364.

`--reading-limit <characters>` sets the limit for a run.

## Tests

`tools/evals/browser-reading.test.mjs` covers the checker, the summary, the report and the comparison over made-up results. It
needs no model and no Chrome.
