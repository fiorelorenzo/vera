---
name: choosing-a-question-channel
description: Use when an assignment has to reach the owner mid-run, whether a question it cannot continue without, a decision between options, a note that blocks nothing, or evidence to look at.
metadata:
  audience: worker
---

# Choosing a channel to the owner

First decide whether to ask at all (`skill://deciding-when-to-ask-owner`). Once you must, the shape of the answer picks the channel, not how important the question feels. The question is whether you can list the possible answers.

| You need | Use | Blocks |
| --- | --- | --- |
| a short answer, or prose | `worker-ask "<question>"` | yes |
| a choice among known options | `worker-ask "<question>" --options "a,b" --gate` | yes |
| the owner to know something, no answer needed | the `tell_owner` tool | no |
| the owner to look at a diff, log, screenshot or page | publish it (artifact, draft PR), then ask with the link in the question | yes |
| the owner to take over a signed-in browser | `skill://handing-browser-to-owner` | yes |

`worker-ask` is the `worker-ask.mjs` script of the dispatch package, run from your own worktree; the run's contract gives its path. It identifies the run by the directory it is run in.

## The blocking question

```
worker-ask "one precise question" --options "first,second" --gate --timeout-min 45
```

- It records the question on your run, where the assistant sees it as the run's `waitingOn` and carries it into the owner's chat, then blocks until the answer is written back. The answer is printed on stdout and the exit code is 0.
- `--options` offers choices. `--gate` also opens a gate, so the question reaches the owner's devices as a push with a page or a panel where one tap answers it. Whichever surface answers first wins; you do not need to care which one. A run that was started with no chat opens the gate on its own, since nothing would carry the question to the owner otherwise.
- Exit 3 means nobody answered within `--timeout-min` (default 60). **Stop.** Leave the branch committed, the PR open as a draft if one exists, and say in your report exactly what is still unanswered. Do not guess in place of an answer that did not come, and do not swap in a smaller problem you can solve alone. Exit 2 is usage, or no run owns the directory.
- A permission request your agent runtime raises becomes a gate in the same store. It is the owner's to answer, not yours to route around.

## The note that blocks nothing

`tell_owner` posts one or two sentences into the owner's chat and raises a notification if they are not looking. Use it for a defect you found and are deliberately not fixing, a decision you took and why, or a sign that a long run is still moving. One note beats five; the end of the run is announced for you. It is not a way to ask: it waits for no reply.

What the assistant sends down to you (usually the owner's own words) is injected into your context and outranks the original brief when they conflict. Call `check_messages` before something expensive or irreversible, and `run_status` to see what the system thinks your run is doing.

## The tracker is not a channel

A comment on the run's issue is written as the owner (`comment_on_issue`), so it notifies nobody and is never a way to ask anything. It is where evidence waits: what you changed, what you ran, what you observed. A question that has to reach the owner goes through `worker-ask`.

## Shape of a good question

One question, answerable in a sentence, with the context needed to answer it. Enumerate two to four options with your recommendation and the reason. Put what the owner must look at behind a link rather than pasting a wall of findings. State that a timeout means you stop.
