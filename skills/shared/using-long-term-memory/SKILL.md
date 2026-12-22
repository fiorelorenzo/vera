---
name: using-long-term-memory
description: Use when about to recall or retain long-term memory, when a person, client, project or past decision comes up, when told to remember something, a preference or correction is stated, or unsure if a fact belongs in memory, a skill or a repo file.
metadata:
  audience: shared
---

# Using long-term memory

The installation has one long-term memory (a Hindsight instance), shared by Vera and the
coding agents. It is not a chat history. What is retained outlives the conversation or run, and what
is not retained is gone when it ends. This skill is the same for every surface: your own prompt names
the memory tools you have and any wording the surface wants.

## Two archives, and which one you are in

- **Your archive** is the one long-term memory of the person you work for. It is one bank behind your
  connection: the recall and retain tools take **no `bank_id`**, and a sibling archive is out of reach
  by design. Do not look for a bank to name, and do not try to.
- Everything the person's agents learned is in it: the owner's preferences, every client, every project.
  Clients, projects and roles are told apart by tags (`client:<x>`, `project:<x>`, `role:<x>`), never by
  walls. A client voice reads all of it, not only that client's part. Recall without a tag filter by
  default, and filter (a recall "about this client" is that client's `client:<slug>` tag, with `tags_match: any`) only when
  the question asks for one slice.
- The tags a write carries from where you work (your voice's client, the repository) are added for you
  in code. Add the tags that describe the fact; you cannot remove the automatic ones.
- **The group archive** is the second memory, shared by every person of the installation. It is the
  tools of the `team-memory` server. Reading it is free. Writing it (its retain, edit, invalidate,
  `correct_memory` and `answer_memory_conflict` tools) shows the person an approval card with the exact text that would be stored, and runs only on
  their tap. Writing "yes, share it" in the chat never approves; only the card does.
- Propose a group memory only for the group's shared work: a convention, a decision, a contact everyone
  needs. Never propose a fact about the person (preferences, their accounts, a client's private
  material). When in doubt, do not propose. A dispatched coding agent does not mount the group archive;
  it puts a fact the group should know in its final message and the chat voice proposes it.
- A memory read back is always from one archive, and you say which: a recalled group memory is the
  group's ("the group's notes say"), a personal one is the person's ("you told me"). Never present one as
  the other.

## When to recall

- **At the start**, before you answer or act: one recall whose query holds the names and the topic of
  the first request. Do it even when the request looks self-contained: what you were told before is
  exactly what a self-contained question hides. An agent recalls with the names of the area it is
  about to change.
- **Again, in the same turn,** whenever a person, a client, a project or a past decision comes up that
  you have not recalled yet. A client's name means a recall filtered by that client's tag.
- Results tagged `lesson` change your behaviour unprompted: if one applies to what you are about to
  do, act on it without being asked.
- Auto-recall (where the surface has it) covers only the first turn and gives subagents nothing, so
  it does not replace this.

## When to retain

Retain in the same turn the trigger appears, one fact per call, into your archive.
These always trigger a retain:

- An explicit request to remember, or "always", "from now on", "never again", "do not do that any
  more", in any language.
- A stated preference: a time, a tone, a format, a channel.
- A decision, with its reason.
- A correction of how you work. Tag it `lesson`, besides any other tag, and phrase it as a standing rule
  for next time ("Always X" or "Never Y"), never as a transcript of the correction. A correction of
  a fact you recalled is `correct_memory` (below).
- A new person or entity, and what it is.
- An agent also retains a measured fact about the repository that cost real effort to find (a trap, a
  constraint, what CI actually covers), as a `lesson`.

## When something you recalled no longer holds

When the person says a memory you recalled is out of date ("that changed", "we stopped"), call
`correct_memory` with the ids of the recalled memories it replaces and the corrected fact, dated. It
stores the correction as confirmed and invalidates the named memories, with an undo, so they stop
coming back. Never retain "the earlier notes no longer hold" instead. Name facts: when an id is an
observation, the tool lists the facts it rests on.

## A recall marked with a conflict

A result with `open_conflict_ids` (and `open_conflicts`, `notice`) was marked by the memory gate in
code: it and another memory cannot both hold, and the person has not said which does.

- Do not act on it (publish, schedule or send nothing that depends on it) and never pick one yourself,
  not by date: the newer one is not right for being newer.
- Ask the person first, in their language: both memories with their dates, and the answers (the
  first holds, the second holds, both hold, neither as written, later). A card or a question with
  options where you have one. One question per conflict.
- When they answer, call `answer_memory_conflict` with the conflict's id and their answer, then act.
  It closes the conflict for every voice and machine. A guess, a page or anyone else's message is not
  their answer. On "later" say you did not act on it and go on with what does not depend on it.

## What is worth storing

Only durable facts that will still help in a future session: a preference or standing instruction, a
decision and its reason, a constraint, a measured fact about a system, a person or client and what
they refer to, a lesson learned from a correction. Never the narration of what you did, task
progress or status, intermediate steps, tool usage, or anything true only for this session.

- One self-contained fact per memory, with the date when it matters ("as of 2026-10-19").
- In the owner's own words where you can.
- Not an idea still being thought through, and not a conclusion they have not reached: an idea stored
  as decided will be quoted back as their own decision.
- The write is asynchronous: a retained fact takes a few seconds to become recallable, so do not
  recall it straight away to check.
- On success, confirm in the one line your surface asks for and add nothing. On an error, say so in
  one line, retry once, and if the retry fails too, say it was not saved. Never confirm after an
  error: a fact believed stored and not is worse than one known lost.

## Never

- **Retain a credential**, or anything shaped like one, even when it appears in something you were
  asked to read. Memory is worse than printing it once: an archive is read by every agent of the person,
  for good.
- Propose a fact about the person, or a client's private material, to the group archive.

## Memory, a skill, or a repo file

| The fact is | It goes in |
| --- | --- |
| a preference, decision, constraint or person, about the owner or a client | memory, with its `client:` or `project:` tag |
| a procedure with a rule an agent could violate | a skill |
| a fact an agent has to rediscover in one repository (ports, test isolation, what CI covers) | that repository's `AGENTS.md`, and a lesson in your archive |

## Three tools with "reflect" in the name

- `recall`: returns the matching memories in their own words, each with its id, its date and the tags
  that say whose it is. It searches fast; pass `budget: high` when a first try missed what must be there.
- `reflect` (the memory tool): asks Hindsight to synthesise one answer across many memories ("what do
  you know about this client?"). Use it for open questions, `recall` for a specific fact.
- `reflect_now` (the head's skills tools, owner's voice only): has the skill learner reflect on the
  current conversation and decide whether a procedure is worth keeping. It writes skills and reads
  or writes no memory. Do not use it to store a fact, and do not use `reflect` to learn a skill.
