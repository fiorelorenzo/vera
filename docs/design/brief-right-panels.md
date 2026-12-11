# Brief: the right panels (browser and tasks) as one family

2026-10-20 (LOR-676, LOR-678, LOR-679). The owner reviewed the product and delegated the design picks while away; the agent
chose, and each choice is reversible (`DECISIONS.md`, 2026-10-20 row). It supersedes the 2026-10-19 browser-panel row where that
row says "a fixed 400px column", "a drawer" as a separate component, "one picture, about every 3 s" and "nothing is
screencast", and the 2026-10-15 tasks tray row where it says the tasks open in a separate sheet and drawer. Taste axes of the
owner's profile apply and are not repeated.

```
Subject      The two panels that sit at the right of the chat: the browser (the agent's Chrome profiles, near live) and the
             tasks (what runs, what waits, what ended). One slot, one panel at a time, one frame.
Audience     the owner, on the phone first and on a laptop beside the chat. Knows what a profile and a task are.
The job      Look at what the assistant is doing in a glance, answer what it asks, take over the screen, clear what is done,
             without leaving the app and without a panel feeling like a different product from the one next to it.
Frame        Header with the title and a close. Beside the chat: a column that opens by width on the left sidebar's own easing
             and duration (300ms, cubic-bezier(0.32,0.72,0,1)), a 4px drag handle on its left edge (the sidebar's, mirrored:
             transparent, a hairline on hover), arrows 20px (80 with Shift), Home and End, a double click resets; the width is kept
             per panel. Too narrow for a column (the chat would drop under 560px): a drawer over the right edge, same handle.
             Under 768px: a bottom sheet with a grab handle that drags down to close, 86% of the screen for the browser, as
             tall as its list for the tasks. Reduced motion: it is simply there.
Entry        Every way in sits at the right: a side-panel toggle at the right end of the header (label on a desktop, live dot,
             tab count, tooltip), the tasks chip at the right of the composer's top edge. One closes the other.
Palette      No new value. Hairlines `border-border-light`, surfaces `surface-primary`/`secondary`, state only through the status
             pairs: info (running, in front), warning (waits for the owner, hidden picture), neutral (finished, idle), error
             (failed). Radius is the small one (`rounded-md`); pills stay round.
Type         Inter at the head's sizes. Section headings 11px uppercase `text-text-tertiary`, rows 14px semibold over 12px meta.
Density      One picture and one strip in the browser; one list in the tasks. Rows are 44px or taller on a phone.
Motion       About 200ms ease on interactive elements and the body's fade, 300ms on the frame. A frame of the page cross-fades
             over the one it replaces (the old one stays under until the fade ends, so nothing flashes empty), inside a box that
             keeps its shape. A row that appears fades in from above; a row that is cleared collapses. All behind
             `prefers-reduced-motion`.
States       Browser: connecting (skeleton), unreachable, profile off, no tab, blank tab, picture hidden (with the reason, in the
             same box), live ("Live" while a front frame is under 3s old, else "12 s ago"), you have control (the screen replaces
             the picture, a banner says so, "Done" is the screen's). Tasks: loading (skeleton), unreachable (retry), empty (one
             sentence and the one action), rows by section, a finished row has a clear control and the footer clears them all.
Signature    The two panels read as one object: same header, same section headings, same row and pill, same hairlines.
Constraints  WCAG AA in light and dark; 390px; keyboard: the handle is a separator with value, the strip and the list are
             buttons; Escape closes a column or a drawer unless the screen view has focus. Every value from the fork's tokens.
Non-goals    Driving the page from the picture (the screen view is how a person drives); a third panel; a panel on a page that
             has no chat beside it (a link to one opens a new chat with it).
```
