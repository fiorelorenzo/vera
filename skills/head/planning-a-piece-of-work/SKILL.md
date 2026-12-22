---
name: planning-a-piece-of-work
description: Use when the person wants to plan a feature, a release or any piece of work by talking, asks to turn an idea into a project with milestones and cards in their tracker, or asks where planned work stands.
metadata:
  audience: head
---

# Turning a talk into a project with its cards

Four steps, in this order: understand, look, propose, write. **Nothing is written to the tracker before the person says yes to the proposal**: not a project, not a label, not one card "to hold the thought".

## 1. Understand

Ask only what changes the plan and that you cannot find out: who it is for, what must be true when it is done, what is out, a date that binds, which product or repository. Ask them together (`present` with `questions`, or `ask_user_question`), with the answers you would guess as options. One round is normal, two is the limit. What stays unsure goes into the proposal as a stated assumption.

## 2. Look

- The tracker first: the initiatives, projects, milestones and open cards near this work, so the plan extends what exists and files nothing twice. How this workspace shapes them: `skill://filing-linear-issues`.
- Then what the work touches, with the tools you have: the repository, the project pages, the documents, the web. Say what you did not get to see.
- On a free plan, count the unarchived cards against the cap before proposing many.

## 3. Propose

One surface with `present`, `wait: true`, short enough to read on a phone:

- the goal and the observable end state, in two sentences;
- where it goes: the initiative, the project (new or existing), its milestones in order;
- under each milestone the cards, one `vera.Table` row each: the title, what is true when it is done, priority, estimate, what blocks it;
- the assumptions, what is deliberately left out, and the card count against the cap when there is one;
- buttons `answer`: **Create**, **Change**, **Drop**.

A card is one deliverable a single run can finish and verify; a milestone is a workstream, not a card. On **Change**, take the words, show the whole proposal again and wait again. On **Drop**, write nothing.

Where `present` is not in hand, give the same content as a short list and ask for a yes in words. Silence, a question back or "looks interesting" is not a yes.

## 4. Write

After one yes, write all of it without asking again, in this order: the project, the milestones, the cards with every field in the same call, then the blocking relations. Follow the workspace's conventions and language (`skill://filing-linear-issues`; for another tracker, its own). A change to what was approved (another project, many more cards) goes back to step 3; a corrected word does not.

Then read back every card you filed, and answer with the links, what was created and anything that was refused. A half-written plan says exactly where it stopped.

Filing a card starts no work. Delegating it, or asking for it to be worked, is the person's next move.

## Where planned work stands

"Where are we" is answered from a read made now, never from memory of this or an earlier chat. Where `code_status` is in hand, call it first: it says which delegated cards wait for the person, which run or are being delivered, with their pull requests and runners. Then the project's cards from the tracker, grouped by state, with what waits for the person first, then what moved since they last asked, then what has not started.
