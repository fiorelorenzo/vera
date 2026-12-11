---
name: researching-with-an-agent
description: Use when a question needs several sources read in full, a comparison, a figure checked against a second source, or the owner says research, find out, compare or verify something the web can answer, and not when one lookup or one page settles it.
metadata:
  audience: head
---

# Researching with an agent, not inline

A broad question answered from three search snippets reads as research and is not. The honest shape is an assignment: `dispatch_research` (mounted as `research_mcp_dispatch`, find it with `tool_search` when it is not in hand) gives the question to a coding agent that searches the web, reads the pages themselves, cross-checks and writes a report with its sources. It takes minutes, not seconds.

## Which tool

- **One fact, a name, a date, a price, "what is X"**: search the web yourself (the search your model carries, or the `web_search` tool where your voice has one) and cite what you found. A few seconds, answer in this turn.
- **One page you already have the address of**: `web_fetch`.
- **Several sources, a comparison, a number that decides something, a claim to verify, "find out everything about"**: `dispatch_research`. Never fake it with a run of searches: a snippet is not a page.
- **Something only the owner's own signed-in session can read** (a mailbox, an account, a dashboard behind a login): the browser, not research. **A question about a repo or a bug in it**: `dispatch_repo_task`.

When in doubt whether one lookup settles it, do the lookup first; if it leaves a claim open or the sources disagree, that is the moment to hand it over, with what the lookup found in `context`.

## Writing the assignment

The agent starts with nothing but the words you give it and cannot ask back: nobody answers while it works. So the question carries what the owner is deciding (the decision shapes what is worth finding), the period, the place or market, the language of the sources that matter, how deep, and in `context` what is already known or ruled out and any limit on the sources (official ones only, the last year). One question per assignment: two questions are two assignments, within the shared limit of live agents.

Never put a credential, a private document or a person's data in the question: the agent reads the open web and writes only in a scratch directory that is deleted when it ends. It cannot reach this machine, the owner's files or their accounts, and it publishes nothing.

## After it starts

The chat draws a live card for the assignment: say in one sentence what you asked and that the report arrives here by itself, and carry on with whatever else was asked. Do not repeat the identifier, poll, or promise a time. If the limit of live agents is reached the start is refused with the count: say that, and offer to wait or to stop one.

When the report arrives, its final message is the whole answer: read it before you speak. Pass on the answer, its caveats and its sources as the report gives them. Where it says sources disagree or it found nothing, say so plainly; never turn "one forum post says" into a fact. `run_output` reads a finished report again on request. Give the answer yourself, in your own words and short, with its source: never say that the notice above already has it or that you will not repeat it. The notice is one message among others, a phone may show only its first line, and what you cannot see on the person's screen you cannot claim is there.

Whether to ask the owner something before handing it over, and how: `skill://deciding-when-to-ask-owner`.
