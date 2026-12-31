# Memory in our own Postgres

**Question.** Do we need a separate memory service, or is the Postgres we already have enough to find the right thing among tens of thousands?

**Answer.** Postgres is enough. On a real memory, a simple search in Postgres answered as well as [Hindsight](https://github.com/vectorize-io/hindsight), the service we would have run beside it. The best way kept both the pieces of what was said and the facts taken out of them. No way was good with things that changed: that part has to be designed, not bought.

Run on 31 December 2026 on the owner's own memory, work in Italian and English: almost 38,000 facts and 28,443 pieces of text. The memory never entered this repository and the copy made for the trial was deleted. Here are only the totals.

## What was compared

Thirty-two questions with an answer that can be checked, 12 of them about something that changed. Each way could show 8,000 characters. A small model answered from those alone, a larger one wrote the right answer from everything the five ways had found and marked the answers, without knowing which way each came from and in random order. Three rounds. The answers on which the ways disagreed were then read by hand.

|Right answers out of 31, average of three rounds||Something that changed, out of 12|Search|
|---|---|---|---|
|Hindsight today|19.0|8.3|934 ms|
|Its facts, plain search in Postgres|19.7|8.7|254 ms|
|The same, with replaced facts left in|21.0|8.0|176 ms|
|Only the pieces of text, no model involved|21.0|7.3|219 ms|
|**Pieces of text and facts together**|**22.3**|8.0|383 ms|

A round moves by two or three answers, so these numbers say "as good", not "better". One question had no answer in what was found.

||Hindsight|Postgres in this trial|
|---|---|---|
|Space of the memories with their text and search|609 MB, 84,000 memories|475 MB, 66,000 memories|
|Space of what is built around them|1.6 GB: links between memories, summaries and their history|None|
|Work for a model in a day|42 million tokens in, 6 million out|Only taking out facts, if we keep them|

Of the tokens in, a twentieth went into taking facts out of the text. The rest rearranged what was already there: merging, summaries, corrections. That day also had a clean-up of the memory, so an ordinary one is lighter.

## What was learned

- **Keep what was said.** The pieces of text alone, with no model involved, did as well as the facts. They cost only the vectors, and nothing is lost by a model that summarised badly.
- **Facts are still worth having.** They answer the questions whose answer is spread over many conversations, which the pieces of text missed.
- **Search by meaning and by rare words, joined by rank, in one query.** Everything used is in Azure's managed Postgres: `vector` and the text search it comes with. Rare words are weighed with a small table of counts.
- **Things that change are the weak point of every way.** About one answer in eight gave as current something no longer true. Marking the facts that Hindsight knew were replaced changed nothing: it knew only 34. A search cannot repair this. When something changes, whoever writes it has to say what it replaces, and a decision or a state needs one place that is updated.
- **Making the vectors on a processor is slow for the first time only.** The small multilingual model took about 45 minutes for 25,000 pieces on a busy machine. Searching, the vector of the question included, takes less than half a second.

## What this does not prove

It is one person's memory and 32 questions chosen by an agent. The facts were taken out by Hindsight, so three of the five ways borrow its work: only the pieces of text stand by themselves, and taking facts out remains ours to write and to pay for. Nothing was tried with many people in one database, where each search must also respect who may read what.

## Run it

It needs an export of a memory in a folder of yours, never in this repository: `facts.jsonl`, `old.jsonl` and `chunks.jsonl` with `{id, text, at}` on each line, `questions.json` like [`questions.example.json`](questions.example.json), and `model/` with `model.onnx` and `tokenizer.json` of multilingual-e5-small.

```sh
docker run -d --name vera-next-memory -e POSTGRES_PASSWORD=<one> -p 127.0.0.1::5432 pgvector/pgvector:pg18
uv run load.py <folder> <postgres url>
OMP_BIN=<real omp binary> uv run compare.py <folder> <postgres url>
```

`load.py` creates the tables and the search. The comparison makes about 600 small paid calls and asks the Hindsight in omp's settings, which it only reads. Remove the container with its data at the end.
