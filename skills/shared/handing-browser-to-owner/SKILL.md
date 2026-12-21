---
name: handing-browser-to-owner
description: Use when an assignment driving a signed-in browser profile hits a login wall, a one-time code, a CAPTCHA or bot challenge, needs a password typed, or is about to click something irreversible or money-moving.
metadata:
  audience: shared
---

# Handing the browser to the owner

A wall in front of a signed-in browser is the owner's to pass, not yours to solve, retry or route around. You hand the screen over, wait, and take it back. A password or a code never travels through the chat or through you.

## What is a handoff

Hand the screen over the moment you hit any of these, without trying a second route first:

- a login form you cannot complete, a second factor, a one-time code, a recovery prompt;
- a CAPTCHA or a bot challenge (Cloudflare, reCAPTCHA, hCaptcha, Turnstile);
- a signup or account-creation flow behind a bot wall: stop at the first refusal (an "access restricted" answer, a slider that passes and a submit that still fails). Retrying spends the profile's standing on a flow built to refuse automation, and a flagged profile is expensive to recover. Hand over the URL and the exact field values so the owner's half is a paste and a click;
- a confirmation you may not give yourself (see "An irreversible or money-moving click");
- an identity-provider sign-in that a product session does not cover (being signed in to a site does not sign you in on its identity provider): a handoff, not a password attempt.

Do not send the owner off to log in on their own: they have no window onto that browser except the one a handoff opens for them, inside the app. Never ask for a password, a code, a recovery key or an API secret in chat, and never type one from memory or read one off a page into your output.

**A bot challenge may already be raised for you.** The browser guard scans what read tools return and opens the handoff itself, adding a line to the tool result. When you see it: do not touch the wall, do not solve it, wait for the owner.

## A password: the field, not the chat

If the browser mount offers `request_secret` and `fill_secret`, use them for a password field: `request_secret` pins that one field and notifies the owner, who types the value outside the chat; `fill_secret` types it into the pinned field and returns only its length. You never receive the value. They are refused in a session where you already ran page script (`evaluate_script`, an init script, a `javascript:` or `data:` address) and on a site with its own service worker: that is a handoff instead. When the mount does not offer them, it is a handoff too. A one-time code is always a handoff: the owner types it into the page.

## From the head (the conversational assistant)

1. Call `request_handoff` yourself, with `profile` (exactly as the installation lists its browser profiles, never invented), `reason` (one line: what this is for and what the owner is to do) and `page` (the http(s) sign-in URL, so the window opens on it and not on a blank page).
2. The result carries `granted` and `deadline`, and no link: there is none to give. The owner gets a notification that opens the live screen inside the app, and the screen is also in the app's browser panel. Tell them in your reply that it is waiting there (tap the notification or open the browser panel); their "I'm done" on the screen also closes it.
3. When the owner taps "I'm done", the conversation continues by itself: your next turn starts with a note that the browser is back. If they write in the chat that they are done instead, call `end_handoff` first: it closes the screen, otherwise open until the deadline. If it answers `closed: false`, say the screen is still open.
4. Either way, call `take_snapshot` and re-read the page before acting.

Only a handoff you requested can be closed with `end_handoff`. One the owner started from the browser panel ("take control") is theirs and ends by their own "I am done", the deadline or their answer. One an agent holds closes by the owner's answer.

One handoff is open at a time on each profile, shared with agents; other profiles are unaffected. A refusal names the reason: tell the owner, and do not retry in a loop.

## From an agent

Run the handoff command from the assignment's own worktree (the dispatch package's `worker-handoff` script; the run's contract gives its path):

```
worker-handoff <profile> "<what it is for, what the owner is to do>" --timeout-min 20
```

It blocks until the owner answers on their phone. Exit 0: resumed, their reply is on stdout. Exit 2: refused (another handoff is open) or usage. Exit 3: expired or closed before an answer. A refusal or a timeout is not a licence to guess: leave the branch committed, say in your report what is still unanswered, and stop.

## On a connected machine

A coding agent on the owner's own machine, driving a browser through the address the machine's connection client gave it, asks with that client:

```
<client> browser handoff <profile> "<what the owner is to do>" --page <sign-in url>
```

`<profile>` is a name `<client> browser list` shows. The owner's phone is notified and the screen opens in the app; the command waits until the handoff ends (`--timeout-min N` sets how long it stays open, 20 by default). Exit 0: it ended, the owner answered or it was closed. Exit 2: refused (the reason is printed, for instance another handoff is open) or a usage error. Exit 3: it expired with no answer. After exit 0, take a new snapshot and re-read the page before acting: the owner changed it.

Never print a link, a sign-in address or a password prompt in the terminal for the owner to open: they have no window onto that browser except the one the handoff opens. `<client> browser handoff --end <profile>` closes the one your machine opened. A refusal or a timeout is not a licence to guess: say what is still waiting on the owner, and stop.

## While the owner drives

While a handoff is open on a profile, only reads run: snapshots, screenshots, page lists, console and network reads, `wait_for`. Every other call, `new_page`, `select_page` and `resize_page` included, is refused with `HUMAN_HAS_CONTROL`. Do not retry; wait. After it ends, the first page-changing call is refused with `SNAPSHOT_REQUIRED` until you take a new snapshot (one taken during the handoff does not count). Another agent re-authenticating through the same profile during a handoff can tear it down: say so rather than restarting it in a loop.

## An irreversible or money-moving click

The owner's list: a payment, a purchase, a transfer, deleting an account or data, sending a message or post in their name, rotating a key somebody else holds, switching a service to live, closing an account. Reading a billing or invoice page, navigating, and test-mode configuration are not on it and need no question.

- **Head:** do not ask in prose first. Present a draft before something leaves in the owner's name or a payment is placed, then make the call. The browser guard holds a gated call and asks in the chat with an approval card. A yes covers that one call only and lapses after a few minutes; a changed argument or another page is asked again. A no is remembered: rewording the same action does not change it, and reaching the same effect through another tool (`evaluate_script`, a key press) is the same action. Report that the owner declined and stop. If a refusal tells you the guard could not ask, call `take_snapshot` and repeat the same action once, exactly as before.
- **Agent on an assignment:** nothing asks for you and there is no chat. Before the click, ask with `worker-ask --gate` (see the worker skill `choosing-a-question-channel`), naming the exact action, the page and what it costs, and proceed only on a yes. A refusal that says there is no chat to ask means stop.

Details of what the guard reads and how an answer is bound to a call: `skill://handing-browser-to-owner/references/gated-calls.md`.

## A credential on screen

Between a secret rendering (an API key, an OAuth client secret, a recovery code) and its dismissal, every inspection call leaks it into a durable transcript, an accessibility snapshot worst of all. Only a boolean check and a click may run. Rule and recovery: `skill://handing-browser-to-owner/references/secrets.md`.
