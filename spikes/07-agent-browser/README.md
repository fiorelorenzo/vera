# How an agent uses a browser

**Question.** Which tool should drive our own Chromium: the open source one of [Browser Use](https://github.com/browser-use/browser-use), the one omp already has, or a small one of ours?

**Answer.** A small one of ours. The agent never holds the connection to the browser, from which a site's access could be read, and the work is done as well. On our own site it costs about a third of the other two; on pages it had never seen, from 7% to 40% less. No account and no paid service is needed.

Run on 31 December 2026 with omp 19.9.1, browser-use 1.0.12 (MIT, in a container, nothing sent out) and the same Chrome for everybody.

## What was compared

- **Ours**, `hand.ts`: one tool looks at the page as text, the other does several steps at once and says what changed. When text is not enough it gives a picture and accepts a point on it.
- **Browser Use**: the agent writes Python that drives the browser directly, with their guide of 9,000 characters.
- **omp**: the agent writes JavaScript in omp's `eval` tool.

Seven everyday jobs on an invented wholesaler's site: find a price among 120, an order in two steps, cancel one of four orders, add up a list that loads while scrolling, a preference inside another site's frame, a card to drag, a code from another page. Then twelve jobs on public pages made by others. The site's own state says whether the work was done, not the agent.

|Right|Ours|Browser Use|omp|
|---|---|---|---|
|Our site, Sonnet 5.6|21 of 21|21 of 21|21 of 21|
|Our site, Haiku 5.5|20 of 21|20 of 21|20 of 21|
|First group of unknown pages, first try|21 of 24|24 of 24|24 of 24|
|The same, after correcting ours|24 of 24|||
|Second group, never seen before by our tool|24 of 24|24 of 24|24 of 24|

All three ways were run together, so what follows can be compared. The price is what the provider asks without a subscription. Counting tokens alone would mislead: most are text read again at a tenth of the price.

|Price of all the jobs, middle time of one|Ours|Browser Use|omp|
|---|---|---|---|
|Our site, Sonnet, 21 jobs|$0.30, 10 s|$0.88, 33 s|$0.89, 21 s|
|Our site, Haiku, 21 jobs|$0.026, 11 s|$0.076, 40 s|$0.093, 40 s|
|Second group, Sonnet, 12 jobs|$0.25, 16 s|$0.27, 25 s|$0.35, 15 s|
|Second group, Haiku, 12 jobs|$0.016, 18 s|$0.020, 27 s|$0.027, 22 s|

The last version of ours, run alone on our site, cost $0.39 and $0.033. It is the version the table above counts.

## What was learned

- **What the tool says matters more than the model.** When a card changed column, the first version said "nothing changed", because the words on the page were the same. Sonnet and Haiku both did it again and moved the card next to it.
- **Never guess between two equal things.** With four buttons called Cancel the first version took one and cancelled the wrong order. Now it stops and asks for the number.
- **A number is worth what it said when it was shown.** After a calendar changes month the same place holds another day. The tool refuses a number whose words have changed.
- **A fixed tool needs a way out.** Code can always find another road, and that is why the others passed the first group at once. The picture with a point is ours, and it does not hand over the connection.
- **Several steps in one request** are where the time is saved.
- With code, Haiku sent the same order twice and said it was done. It happened once in 42 jobs.

## What this does not prove

Our tool was written on the first site and corrected after the first group, so only the second group is a fair test, and it is small. No page needed a sign-in of a real person, none blocked agents, and very large pages were not tried. Uploads, downloads, and the person's yes before something important are still to write. The seconds depend on how busy this computer was.

## Run it

```sh
docker build -t vera-next-harness .
OMP_BIN=<real omp binary> bun main.ts 1 <model>
```

It makes paid requests on the login of whoever runs it. `OUTSIDE=1` and `OUTSIDE=2` use the public pages, `ONLY=ours` one way or one job.
