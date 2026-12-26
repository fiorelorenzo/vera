# Vera Code's queue in the head

The page at `/code`, titled "Vera Code": what Vera Code is working on, what comes next and why, and what waits for something. The order, the reason codes and the service's answers are in `docs/develop/servers/code.md` ("The order of the queue"); the decision is in `docs/develop/decisions.md`.

## Who sees it

The sidebar offers it with `features.code` on, to a person who has cards there and to an administrator (`users.manage`). The service decides whose cards are answered, from the signed-in session's address; the page never does.

## What it shows

| Group | Cards | The line under a title |
| --- | --- | --- |
| In progress | held by a run, or being delivered, with no question out | the machine, or the delivery step |
| Next | waiting only for their turn or a free place, the first to be taken on top | why it holds that place (put first, priority, a card it blocks, due date), then a full project or machine |
| Waiting | a question out, a blocker, a usage limit, no machine that can run it, a tracker that does not answer | what it waits for |

A reason code the page does not know reads "Cannot start yet" and puts the card in Waiting. A card Vera took by itself says so.

A card opens to its address in the tracker (asked when it is opened) and its pull request, and, when it waits for an answer, to the question as the same row the chat answers it in. A question that went to somebody else is only said to be out.

- **Do this first** is on every card of Next but the top one, and "Take off the top" on a card that was put first. It goes from a card that has started, which the service refuses as well.
- **At once, at most** is `code.limits.atOnce`. Who holds `settings.write`, with the Settings service there, changes it with the arrows: the same change Settings saves, with its job's status under it. Everyone else reads it.
- The page asks the service again every 5 seconds while the tab is visible, nothing in a hidden one, and at once when the person's open questions change. The sidebar asks once a minute. An answer of a service older than the page reads as one that is not answering.
- While the pointer is over a card or the keyboard is on one, every card keeps its place; new ones wait. The focus a click or a tap leaves behind holds nothing. Moves are animated, and still with reduced motion. A screen reader hears a move once.

## Where it is

`client/src/components/Code/Queue/` (the page, its sentences, the sidebar's entry), `client/src/hooks/useCodeQueue.ts`, and the routes `GET /api/tenant/code/queue`, `POST /api/tenant/code/queue/first` and `POST /api/tenant/code/queue/link` (`api/server/routes/tenantCode.js`). All `TENANT-ONLY`. Outside those files a merge of upstream must keep the `code` route (`routes/index.tsx`), its place among the page routes (`UnifiedSidebar/pageRoutes.ts`), and the sidebar entry (`hooks/Nav/useUnifiedSidebarLinks.ts`, `UnifiedSidebar/ExpandedPanel.tsx`, `UnifiedSidebar/railLabels.ts`).
