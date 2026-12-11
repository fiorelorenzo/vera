# Brief: the screen, inside the browser panel

2026-10-20 (LOR-674). The owner reviewed the app and asked that every interaction stay inside the PWA, with a near-live view of
a browser profile and screen control in the panel. The owner was away and delegated the design picks; they are the agent's and
reversible. It replaces the screen link of the earlier handoff (`/h/<id>/<token>`, a page outside the app, LOR-248, LOR-521) and
the panel's "open the screen" link (LOR-603, LOR-646). Taste axes in the owner's taste profile apply and are not repeated; lines
marked *inferred* were filled from the repo and the profile.

```
Subject      One Chrome profile's live screen, interactive, shown in the right panel (`ScreenView`, noVNC), over the signed-in
             session. Started by "Take control", by a worker's "open screen" in the tasks panel, or by the notification a handoff
             the assistant asked for raises (`?browser=<profile>&control=1`).
Audience     the owner, on a phone first, usually to type a password or a code into a page the assistant cannot get through.
The job      See the page exactly as the assistant left it, tap and type on it, press Done, and have the assistant carry on.
Palette      No new value. The head's tokens only: `surface-primary`/`surface-secondary`, `border-border-light`,
             `text-text-secondary`, the green `surface-submit` for Done, `status-error` for a refusal, `status-info` for
             connecting. A hairline frame around the screen, no glow, no shadow. (inferred)
Type         Inter, as the head. Status lines `text-sm`, button labels `text-sm` semibold. Nothing monospace.
Density      Compact toolbar of five buttons above the screen (keyboard, paste, zoom, Done, close); the screen takes the rest of the
             panel and is scaled to fit. Bottom sheet under 768 px, the panel's own width above. Every control is 44 px on a coarse pointer.
Signature    The screen-shaped skeleton while it connects (the real aspect ratio, a hairline frame, a slow single pulse behind
             `prefers-reduced-motion`), which becomes the screen without a jump.
States       starting (a handoff is being opened), connecting, live, ended (the handoff closed: say so, offer "Take control again"
             and Close), error (the host refused or could not be reached: its reason, "Try again"). A drop while live reconnects
             itself three times (1 s, 2 s, 4 s) with a fresh ticket each time, quietly; a close the host says is the handoff's
             end never retries.
Motion       120 to 200 ms ease on the toolbar and the state changes, none at all with `prefers-reduced-motion`.
Input        Mouse and keyboard as they are on a desktop. Phone: tap is a click, long press a right click, two fingers scroll
             (noVNC's own gestures), a keyboard button opens the soft keyboard on a hidden field, a paste button sends the
             clipboard, a zoom toggle switches from "fit the panel" to 1:1 with one-finger pan. Pinch is noVNC's remote zoom and was not removed.
Copy         "Take control" starts it; "Done" ends it. The panel never says "link". No emoji. Italian written natively.
Non-goals    Recording, a second viewer, file transfer, sound, a standalone page of the screen.
```

What the screen is not allowed to do, the one rule behind the design: nothing the chat voice's model can read ever holds an
address, a ticket or a key of the screen. The page asks the head for a 20-second single-use ticket with its session, the head
bridges the socket, and the host closes it within two seconds of the handoff ending (`docs/servers/dispatch.md`, "The screen is
shown inside the head").
