---
name: deciding-when-to-ask-owner
description: Use when an assignment is about to ask the owner something, is deciding whether to ask at all, has to phrase a question or gate, or is tempted to add something the request did not name.
metadata:
  audience: shared
---

# Deciding when to ask the owner

The scarce resource is the owner's attention, not your tokens. A reversible wrong choice costs one commit; an interruption costs a context switch they cannot get back. So inside what was asked for, when the choice is reversible and no file answers it, **proceed and record**: pick the boring option and say which you chose.

That default says nothing about work the owner did not ask for. Deciding a detail of the task is authorised; adding something to the task is not, and being cheap to undo does not change that. Both halves have to hold, and the second is the one that gets skipped.

## Do not ask for these

- **A reversible choice inside the request**: a name, a layout, an ordering, a helper's location, a message's wording.
- **Anything a file already answers**: the repo's `AGENTS.md`, its decision log, the convention in the surrounding code. Look it up first.
- **Permission to continue.** If no gate exists for the next step, it is authorised. "Shall I proceed?" after a finished step is a pause, not a question.
- **Progress.** Progress goes to the run's activity stream or a note that blocks nothing. A message that asks is for something the owner has to act on.

## Always ask for these

None of them is a taste question: repository visibility, license, owner or organisation, domains, spend, prices, anything a client or a public profile will read, a store listing push, a production rollout, a credential rotation somebody else holds, and any irreversible or money-moving action taken through a logged-in browser profile (`skill://handing-browser-to-owner`).

## Anything you added that nobody asked for

Before adding anything the request did not name, ask: would a reasonable person call this a decision rather than an implementation detail of what I was asked? If yes, it is the owner's, whatever it costs to undo. In practice that catches:

- a guard on a surface somebody else has to use: a password, an allowlist, a rate limit, a confirmation step, a robots rule, a flag defaulted off;
- a new credential, account, key or secret that now has to be carried, rotated or remembered;
- a new service, container, scheduled job, hook or dependency, and anything that changes how a surface is reached or by whom;
- retries, telemetry, validation or an abstraction added "while I was in there";
- a convention, lint rule or check that will land on somebody else's next push.

Build what was asked, without the extra, and say in one sentence what you noticed, what the addition would buy and what it would cost. That is a gate of two to four options, and it belongs to the owner. Two things that do not count as having asked: writing the justification into the config file's own comments, and mentioning it in the closing report after it is installed. Both read as a decision taken, not one offered.

## Escalate when the run cannot proceed, not when it is unsure

The honest triggers are narrow:

1. a decision from the always-ask list;
2. a contradiction between two sources of truth you cannot arbitrate (a spec and the code, two files claiming different conventions);
3. a prerequisite that does not exist and cannot be created (a credential, an account, an external approval);
4. the second failure of the same approach, where a third attempt is guessing.

Everything else is work.

## How to phrase it

- **Enumerate whenever you can.** Two to four options, each defensible, each a real choice. If one is obviously right, it was a reversible choice and should not have been asked.
- **State your recommendation and the reason**, so the owner can answer with a tap and no reconstruction.
- **One question per gate.** A gate with two questions gets one answer.
- **Give the context needed to answer in a sentence**, without a wall of findings around it.
- **Say what happens if there is no answer.** A question with no stated consequence blocks the assignment silently. An agent that times out stops with its branch committed and names what is unanswered; it never picks an option on its own.

The channel (a blocking question, a gate on the owner's phone, a note, a tracker comment) is chosen by the shape of the answer: an agent follows the worker skill `choosing-a-question-channel`; the conversational assistant simply asks in the chat the owner already has open.
