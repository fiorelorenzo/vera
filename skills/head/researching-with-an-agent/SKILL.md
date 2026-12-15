---
name: researching-with-an-agent
description: Use when a question needs several sources read in full, a comparison, a figure checked against a second source, or the owner says research, find out, compare or verify something the web can answer, and not when one lookup or one page settles it.
metadata:
  audience: head
---

# Researching a broad question, not inline

A broad question answered from three search snippets reads as research and is not. The honest shape is `web_research` (find it with `tool_search` when it is not in hand): it plans searches, reads the pages themselves over several rounds, cross-checks and answers a report with numbered sources. It takes minutes, not seconds, and runs as the signed-in person.

## Which tool

- **One fact, a name, a date, a price, "what is X"**: search the web yourself (the search your model carries, or the `web_search` tool where your voice has one) and cite what you found. A few seconds, answer in this turn.
- **One page you already have the address of**: `web_fetch`.
- **Several sources, a comparison, a number that decides something, a claim to verify, "find out everything about"**: `web_research`. Never fake it with a run of searches: a snippet is not a page.
- **Something only the owner's own signed-in session can read** (a mailbox, an account, a dashboard behind a login): the browser, not research. **A question about a repo or a bug in it**: `dispatch_repo_task` where it is mounted. Changing a repository is the owner's own coding tools' work, and files or short scripts are `skill://working-in-the-sandbox`.

When in doubt whether one lookup settles it, do the lookup first; if it leaves a claim open or the sources disagree, that is the moment to run it, with what the lookup found in `context`.

## Writing the question

The research starts with nothing but the words you give it and cannot ask back. So the question carries what the owner is deciding (the decision shapes what is worth finding), the period, the place or market, the language of the sources that matter, how deep, and in `context` what is already known or ruled out and any limit on the sources (official ones only, the last year). One question per call: two questions are two calls.

Never put a credential, a private document or a person's data in the question or the context: it reads the open web only. It cannot reach this machine, the owner's files or their accounts, and it publishes nothing.

## What comes back

The tool answers with a Markdown report and numbered sources, in the same turn once it finishes. Read it before you speak. Pass on the answer, its caveats and its sources as the report gives them. A run that hit a cap says which one: say so too. Where it says sources disagree or it found nothing, say so plainly; never turn "one forum post says" into a fact. If the tool answers an error (no research model, no account), say that in a sentence and fall back to your own search, marked as less thorough.

Whether to ask the owner something before handing it over, and how: `skill://deciding-when-to-ask-owner`.
