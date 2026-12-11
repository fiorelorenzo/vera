# Brief: the browser card

Revised 2026-10-14 (LOR-592, LOR-593). It replaces the 2026-10-07 card (LOR-533), which drew one picture per call or per
folded group and nothing else. The owner asked for one card per Chrome profile per turn that changes while the turn runs and
holds the whole history and the open tabs, with the browser's confirmations answered inside it instead of on a separate
page. The owner chose layout A of two drawn options and asked for pictures on every profile, on 2026-10-14. Taste axes in
the owner's taste profile apply and are not repeated; lines marked *inferred* were filled from the repo
and the profile.

```
Subject      What one of the agent's Chrome profiles did during one answer: every call it made there, the tabs it
             has open, the page as it looks now, and, when an action needs a yes, the question. One card per profile
             per assistant message, live while the message streams.
Audience     the owner, on the phone first and the desktop second, often reading a turn while it runs. The owner knows the
             tools exist and never reads their JSON. (inferred)
The job      Answer "what is it doing in that browser, where is it, and does it need me" at a glance, and let the owner
             say yes or no to a risky action right where it is asked.
Palette      No new value. The head's own tokens: `border-border-light`, `bg-surface-primary`, `text-text-secondary`
             for the card as every result card; the state pill and the question band use the status pairs that
             already exist (`status-info` while working, `status-warning` while it waits for the owner, a neutral
             `surface-tertiary` when finished); the yes is the head's green submit (`surface-submit`), the no an
             outlined `text-destructive` (DECISIONS 2026-10-06 and 2026-10-14).
Type         Inter, as the head. Title `text-sm` semibold, the count line and captions `text-xs`, steps `text-sm`.
             Nothing monospace: the card names actions in words, never a tool name or arguments.
Density      Compact on a phone: header, the question band only while asked, one row of tab chips that scrolls
             sideways and picks a tab (LOR-599), that tab's current picture (`object-contain`, at most `max-h-[28rem]`),
             one caption line, that tab's last three steps, and a "Show all N actions" control that opens the whole turn
             across every tab in place.
Signature    The card belongs to the profile and the turn, not to a call: it is anchored where that profile was first
             used in the message and every later call of the same profile updates it, so a turn that works in two
             profiles shows two cards and a new turn starts a new one. The question sits in the card of the profile
             it concerns, worded as the action ("Sì, fai clic").
States       Working (a call of this profile is running or the message is still streaming), waiting for your yes (a
             confirmation of this profile is pending), finished. A step is done, running, failed, waiting for you,
             or answered no. The picture is the newest frame of the profile that loads; while none loads, or after
             every frame expired, the card has no picture and no placeholder, and the steps and tabs still show.
             The question band: asked, sending (buttons disabled), then gone, the step saying what the owner answered.
Constraints  Multilingual from the first commit: every string a locale key, `en` and `it` with identical key sets.
             Hosts and page titles are data and never translated; a URL path, a query or a typed value is never
             shown. Light and dark from the head's tokens, named tokens only. Italian runs about 20% longer, so the
             header and the question wrap at 390px instead of cropping. Reduced motion: the running mark does not
             spin. axe clean in light and dark at 390px.
Non-goals    No zoom, click-through or download of the picture, no thumbnail per step (option B, not chosen), no
             live video, no clock time per step (a tool call carries none, and adding one costs the model tokens on
             every call). Not the handoff: nothing here drives the browser. No card for a server that is not a
             browser mount. Not a picture of every tab: a tab the agent never changed has none and says so, and a
             picture older than the store's 15 minutes is not kept for the history (the steps are the history). A
             chip selects what the card shows and nothing else: it never switches the browser's own tab.
```

## The two options and the choice

Drawn at 390 and 1440 wide, light and dark (`~/.cache/tmp/card-options/`, not committed): **A**, the question band at
the top, tab chips, the current page large, the last three actions and "Show all N actions"; **B**, a timeline with a
thumbnail per action and the question as a step in it. **The owner chose A** (2026-10-14): the current page is what the owner
looks at, and a thumbnail of a 1440px page per step shows nothing a person can read while making a long turn very tall.

## Layout A, as built

- **Header.** A globe mark on `surface-tertiary`, the profile's name (the mount's `title`, the server name when it has
  none), and under it "N actions · M tabs open". The state pill at the end: "Working", "Waiting for your yes",
  "Finished".
- **Question band** (only while a confirmation of this profile is pending). The lead names the action and the site
  ("Can I click on linkedin.com?"), the line under it is the reason the guard gives (shown as written), and two buttons
  that name the action: the tool's own yes ("Yes, click", "Yes, type", ...) and "No, leave it". The yes approves that
  exact call once; it is not a standing permission for the profile.
- **Tabs** (LOR-599). From the newest page list a call of this profile returned in this message (`## Pages`), or, when none
  did, the pages its calls named: one chip per tab, its title (its host when it has no title, "Tab n" for a page no list
  showed, "#n" after two tabs that read the same). The chips are a tab list of buttons (one in the tab order, arrow keys,
  Home and End select and focus), and the selected one has the heavier border and a semibold label. The card opens on the
  tab of the newest call and follows it while the turn runs; once a chip is pressed it stays there, and falls back to the
  newest call's tab if that tab is closed. Absent when no call listed or named a tab.
- **Picture.** The selected tab's newest frame that loads (the frame line names the page, `frame: <id> page: <n>`), with
  the caption "host · temporary copy until 14:47" (the time from the frame route's own expiry header). Never another tab's
  picture under the chip while it loads. A tab with no frame says "No picture of this tab" when there is more than one tab;
  one whose frames are all gone says nothing, as before. A message of the earlier shim, which names no page, keeps its
  one picture for the profile.
- **Steps.** The selected tab's calls, in order, last three shown: a status mark, a verb, and the site it acted on
  ("Opened linkedin.com", "Clicked · linkedin.com", "Read the page · photos.google.com"). A call that names a tab, a
  `select_page` and a `new_page` belong to it; a call of no tab (`list_pages`) is in the history only. With one tab every
  call is its. "Show all N actions" opens **every call of the turn across the tabs**, each naming its tab after the site
  ("Clicked · linkedin.com · Feed | LinkedIn"), and "Show fewer actions" closes it. A tab with no calls says so.

## The data

The card is computed from the message's own content on every render, so it updates with each streamed delta and needs
no new event. Each tool call part carries its server (`mcpServerName`); the steps come from the calls, the tabs from the
newest `## Pages` list in a result, the picture from the `frame: <32 hex>` line the shim adds after a page-changing
call. **Pictures are taken on every browser mount**, `browser`, `browser-acme`, `browser-studio` and
`browser-outpost` (the owner's call, 2026-10-14, widening the 2026-10-07 `chat`-only choice): a short-lived copy of the
client pages Aria browses for those voices now sits beside the personal ones, under the same rules, in
`docs/servers/browser.md`, "A picture of each page the agent changed".

## Answering in the card

A browser action the guard holds no longer becomes a gate, a push and the `/d/` page. The head's own tool approval pauses
the turn before the call (a `PreToolUse` hook asks the escalation service whether the call is gated), the card shows the
question, the owner's answer resumes the turn, and the escalation service learns it bound to that one call, so the shim lets
exactly that call through. The push that tells the owner a question is waiting opens the conversation, never a decision link.
`docs/servers/browser.md`, "Confirming a browser action in the chat", has the mechanics.
