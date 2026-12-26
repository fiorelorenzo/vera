---
name: planning-a-piece-of-work
description: Use when the person asks for a feature, a change or a plan, to turn an idea into a project with cards, with or without code, or where planned work stands. Not for cards they only dictate (filing-dictated-cards), a quick question or small talk.
metadata:
  audience: head
---

# Planning a piece of work

**When no plan is needed.** Cards the person dictates, one or many, are filed at once as `filing-dictated-cards` says: load it before the first. While a plan is open, a card that belongs to it goes into the tree. A question is answered, small talk is talk. Plan when the work is several cards you have to work out, or when you cannot say what done means without reading or asking.

Then: read, ask, draw, check, propose, write. **Nothing of a plan is written to the tracker before the person says yes**: not a project, not a label, not one card to hold the thought. In a chat of a project, keep the plan's record from the start (`plan_start`, then `plan_note` for what you find), so it survives days and a closed chat. Without that tool, keep it in the chat or a project page.

## 1. Read before you answer

- What was decided already: project pages, design documents, decision notes, memory. Do not ask it again.
- The board, before proposing anything: projects, milestones, open and recently closed cards near this work. Where `plan_board` is there, search with it: it reads the board once, so do not list and open the cards one by one. Update, extend or link what exists instead of filing it twice.
- What the work touches: the code (`repo_tree`, `repo_search`, `repo_read`, `repo_history`), documents, pages, the web. Work without code is planned the same way, on its documents and board.
- Say what is **verified** (with file, line and commit, or the page or address) and what you **suppose**. A card's text or a summary is not proof of what the code does. "There is no X" holds only after searching for it.
- That a test passes, a build works or a dependency is old is verified by running it where you can (the code reader's repo_check), with its command and commit. A run that gave no verdict is not one.
- **Deployed is not merged.** Say what people run today apart from what is only in the main branch or a draft. If you cannot see the running version, say so.
- Without a tool for one of these, say what you did not see and go on.

Stop reading when you can name what changes, where, and what would prove it done, and one more file would not change a card or a question. Detail only the implementer needs belongs to the card's own pick-up.

## 2. Ask only what changes the work

Never ask what a page, the code or the board answers. One decision per question, with the options and the one you recommend and why, in words the person can judge. Ask one at a time; with `plan_ask`, where an answer may take a day, ask together those that do not depend on each other, then end your turn. Without it, ask in the chat. What is still unsure and cheap to reverse goes into the proposal as an assumption.

## 3. Draw what must be seen

A choice about a screen, a flow or a layout is not asked in words: draw the options, on a phone width too, with real structure and invented data (`publish_artifact` with its questions, see `skill://publishing-artifacts`). Without artifacts, sketch it in the chat and say it is a sketch.

## 4. Check before proposing

The request usually names one case. For each line, state the answer in the proposal, ask it, or say it does not apply:

- **Everybody**: does it hold for every person, every voice, every tenant (client or workspace) and every tracker, not only the example?
- **Setup**: who turns it on or configures it, where, and what happens before they do?
- **Phone**: how is it used on a small screen?
- **Today**: what of it is deployed, only merged, or missing?
- **Failure**: what does the person see when a step fails, is refused, runs out or is retried?

## 5. Propose

A card is one deliverable one person or one run can finish and check, and it stands alone: an **observed** fact (what is so today), the outcome **needed**, a **done when** somebody can test (not "works well"), its dependencies, an estimate, what is not in it. A milestone is a workstream, not a card.

In your answer say the goal and the end state anyone can observe, in two sentences, what is verified, what is assumed, and the card count against the tracker's limit where there is one.

**With `plan_propose`** (the plan has its record), the proposal is a tree the person reads, edits and approves where the plan is drawn. Do not draw it a second time and do not ask for a yes in words. Its answer says where the cards will go and what that tracker cannot hold (`target`): say that too.

- Give the project (new or existing), the milestones in order, and each card with its title, its text (observed, needed, done when), its estimate, what it waits for (`after`), and the existing card it repeats or touches. `plan_propose` compares each card with the board and marks that itself: read what it answers, remove or merge what was done already, and give `overlaps` only for one it missed. Put what is left out in `leftOut`. At most 100 cards and 20 milestones.
- Each card and milestone has a short id of yours. Keep it: it is how that card is changed.
- They drop, edit and move cards on the tree, and ask for changes there or in the chat. Read the tree with `plan_status`, naming the cards whose text you need, then call `plan_propose` with only what changes, by id. The rest stays. What they changed is theirs: the answer says what was kept, so do not send it again.

**Without it**, one surface (`present`, `wait: true`), short enough for a phone: the project, the milestones each with what closes it, a `vera.Table` row per card (title, done when, priority, estimate, blocked by, existing card), what is left out, and buttons `answer`: **Create**, **Change**, **Drop**. Without `present`, give a short list and ask for a yes in words. On **Change**, change what was asked, keep the rest, show it again. On **Drop**, write nothing.

Silence, a question back or "looks interesting" is not a yes.

## 6. Write

One yes files the whole plan, without asking again.

A tree approved from `plan_propose` is filed by the planning service: create none of it yourself. It creates the project, milestones, cards and blocking links on the project's linked tracker, as the person, writes into or links the existing cards as they picked, reads everything back, and where no tracker is linked keeps the plan as a page of the project. `plan_status` says what each card became, what differs and where it stopped. They can take it back from the tree for a day.

Otherwise write it yourself: project, milestones, cards with every field in the same call, then the blocking links. Follow the tracker's conventions, labels and language, with its skill where you have one. Then read everything back and answer with the links, what was refused or could not be held, and where a half-written plan stopped. A materially different plan goes back to step 5. With no tracker, the plan is pages of the project.

Filing starts no work: asking for a card to be worked is the person's next move.

## Where planned work stands

"Where are we" is answered from a read made now, never from memory. Call `plan_status` and, where you have it, `code_status`; then read the project's cards: what waits for the person first, what runs, what moved since they asked, what has not started.
