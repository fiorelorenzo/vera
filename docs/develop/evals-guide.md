# Evals: questions about how Vera works

Ten common questions, in English and Italian, asked to a real model that has the product's own two guide skills and their pages: what it answered, which page it opened and whether it named it.

```
node tools/evals/guide/run.mjs [--model anthropic/claude-sonnet-5-6] [--out <file.md>]
```

The model is reached through `omp auth-gateway stdio`, on the credentials and the plan of whoever runs it: the run reads and writes no key. It needs no running installation. The model is given the two skills by name and description and the tools `skill` and `read_file`, as the head gives them; the head's other tools and an agent's own instructions are not there, so a run says how the skills and the pages do, not how a whole agent does.

The questions and the page each expects are in `tools/evals/guide/questions.json`. A question passes when its page was opened and the answer says the page's title. Whether the answer is right is read by a person, beside the page. A new page worth asking about gets a line there.
