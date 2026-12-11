# Each person's browsers in the assistant (LOR-932, LOR-933)

The assistant already holds a person's skills, always-on rules and memory for every machine they connect. Browser profiles were the
last piece that lived twice: a devbox kept its own headed Chrome profiles that the person's hand-run coding agents drove, and the
installation kept browser containers its voices drove, with the same accounts signed in on both sides. A new installation had only
the second half. This document is the design that moves the first half in. The owner's decisions are rows of `DECISIONS.md`
(2026-11-21).

## The model

A browser profile belongs to one person. It has a name, an owner, a purpose line, an egress policy and the voices that may use it.
The profiles of the tenant file (`containerBrowser.voices`, each with the browser mount that drives it) and the profiles made in Settings
(`<state>/settings/browser-profiles.json` plus the volume labels) are the same kind of thing and are managed the same way: Settings
sets and changes the owner of either, and chooses the voices that use it (for an operator profile through the tenant's change flow, for a made
profile by writing its browser mount). `assistant backup` already carries every profile volume.

## Full control for a person's coding agents

The owner's call (2026-11-21): a person's coding agents get the raw debugging protocol of that person's browsers, the control a
devbox profile gave them, not only the gated browser tools the voices use. The voices keep the gated path (the shim, its gate and the
approval card); this is a second path, for coding agents on the person's connected machines only.

```
coding agent
  -> vera client door      127.0.0.1:<port>/<token>          the machine's door token (file 0600 on that machine)
  -> head machine relay    /api/machines/remote/browser/<p>  the machine's key; the person holds browser.use and owns <p>
  -> browser broker        /raw/<p>                          the service key and the person's signed identity
  -> browser front         /cdp-raw                          the profile's bearer, derived by the broker, never leaves it
  -> Chrome                127.0.0.1:9222 inside the container
```

Every hop serves the DevTools HTTP endpoints (`json/version`, `json/list`, `json/new`, `json/close`, `json/activate`) and the
WebSocket, and rewrites the addresses it answers with to its own base, so a client only ever sees the hop it talks to (`app.cdp_url`,
Playwright and screenshot tools work unchanged). The broker starts the profile on first use and an open socket keeps it from the idle
stop. Each session is written to the browser decision log with the initiator `machine-raw-cdp`, the person, the machine and the profile.

What it gives up, on purpose. Chrome's raw protocol is full control: a page opened through it is not judged by the shim's gate, and a
password typed through it is not held by the secret flow. The containment is who can reach it: only a machine the person paired and did
not revoke, only for that person's profiles, through four authenticated hops, none of which hands the profile bearer to the machine.
What does not change: a dispatched worker gets no browser of any kind (its container has no route to the host's loopback and holds no machine
key, `browser-isolation-proof-2026-11-01.md`), and another person's machine reaches nothing of this person's.

## Moving a devbox's profiles in

Chrome cannot open a profile last written by a newer Chrome, so the image's Chrome is never older than the devbox's (pinned in
`deploy/browser-container/Dockerfile`). The devbox encrypts cookies and saved passwords with Chrome's basic store, so the image's Chrome
uses the same store and a copied profile opens signed in. The copy, per profile, on the installation: back up the target volume, stop the
container, copy the devbox profile (stopped) into the volume without caches and lock files, give it to the browser's user (uid 10001),
start it, and check the sites it is signed in to. The devbox's profiles stay as they are until every copy is checked; then the devbox's
browser tooling retires.

An update whose release changes the browser image brings the running profiles up on the new image, healthy, before the next head reads
their tools (LOR-930).

## The agents repo

What a devbox kept outside the product moves where it is carried to every machine: the generic hooks (the reflect gate, the UI render
reminder, the Gmail format guard) are installed by the vera client as copies for omp, Claude Code and Codex; each script a skill uses travels
in that skill's folder of the person's library; what only one machine runs points at the synced copy.

## Settings, one ownership rule

What belongs to a person (their browsers, their own connectors, their machines, their plan accounts, their memory, their library) is
managed by that person on their own pages; the admin area shows the same objects for everyone, with the owner, and can make one for any
person, give it to someone else or remove it. What belongs to the installation (shared connectors, team skills and skill sources, models,
repositories, features) lives only in the admin area. The screens go through a brief and an approved picture first
(`skill://ui-brief-first`).
