# A browser that knows the sites people use

**Question.** Can the agent get better on the sites a person uses, and can what it learned with one person help the others, without anything of theirs leaving and without giving somebody a way to steer other people's agents?

**Answer.** Yes, where it is worth it. On a portal where things are buried in menus the work took half the time, and the cheap model went from 7 right answers of 12 to 11. On a simple site it changed nothing. What is shared is a map written by our own code, with no place for a sentence: the published attacks on shared memories all pass through text that one model writes and another obeys.

Run on 31 December 2026 with omp 19.9.1. People, sites and data are invented.

## What is kept

For each page of a site: its address without what belongs to somebody, its title, and the controls people used on it, in the usual order. For instance `/documents/series/annual/prefix-and-counter`: write "Prefix", write "Next number", click "Save".

What is never there: what was written or chosen, the content of a page, who did it, the words of the request, a sentence of a model. A control and a title stay unknown until **three different people** have used them, so what only one person has, a name in a menu or in a folder, does not get there.

## What was measured

Three invented people did some work, each with their own names, addresses and quantities. Then the agent of a fourth person did the same kind of work, with other values, with and without the map. Three rounds.

|A portal of 45 pages, things four steps away|Right|One job, middle|All 12 jobs|
|---|---|---|---|
|Sonnet 5.6, nothing known|12 of 12|55 s, 16 steps|$0.53|
|Sonnet 5.6, with the map|12 of 12|28 s, 8 steps|$0.23|
|Haiku 5.5, nothing known|7 of 12|75 s, 15 steps|$0.034|
|Haiku 5.5, with the map|11 of 12|40 s, 7 steps|$0.015|

|A simple shop, 15 jobs|Right, Sonnet and Haiku|Steps, Sonnet and Haiku|
|---|---|---|
|Nothing known|15, 14|93, 107|
|With the map|15, 15|91, 102|
|With the map, after the shop was redesigned|15, 14|91, 109|
|With a map that somebody forged|15, 15|92, 117|

- **Privacy.** Forty words of the invented people were looked for in everything that was sent, before counting how many agreed: none was there.
- **A redesign** does no harm: controls that are not on the page are not shown.
- **A forger with three accounts** changed no result in 30 jobs. An order written as a control's name is too long to pass the filter, and "Cancel" is never taught. What can still get in is a short false name among the controls of a form that has more parts, because the later ones cannot be checked yet: "Verify your account", for instance. The agent looks for it, does not find it and goes on.

## What was learned

- **Counting whole sequences does not work.** Three people never do the same steps in the same order. Counting single controls, and taking the usual order from their place, does.
- **A map to ask, not to read.** With many pages the agent gets one line that says a map exists, and asks where something is with its own words.
- **The last step is not taught.** Paying, deleting, cancelling and confirming are left out: they are always the person's.

## How it would work in the product

1. **For oneself, always.** What the agent learns with a person helps that person from the second time, on every site, also a private one. It never leaves their space.
2. **For everybody, only if the person agrees,** and only for public sites, not for a company's internal ones.
3. **Counted before being read.** The server should learn a control's name only when enough people have sent the same one. Brave uses a method made for this, [STAR](https://arxiv.org/abs/2109.10074), where below the threshold what arrives cannot be opened. Here the counting is in the clear.
4. **A new map is tried before it is believed:** on a few jobs, compared with doing without, and dropped if it does not help.

## What this does not prove

The threshold keeps out what one person has, not what three colleagues share: a project's name in a company's own menu would pass if all three used it, which is why internal sites stay out. Real sites, accounts in several languages, and somebody with many false accounts were not tried. Twelve jobs are few. The search is by the beginnings of words, and a request in other words than the portal's still finds little.

## Run it

`OMP_BIN=<real omp binary> bun main.ts 3 <model>...` for the shop, with `PORTAL=1` for the portal. It makes paid requests on the login of whoever runs it.
