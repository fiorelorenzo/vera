# Watch and use the agent's browser from a phone

**Question.** Can a person watch the browser an agent is using, take it in hand from a phone and write with accents, without a remote desktop?

**Answer.** Yes. The page leaves as pictures, touches and text come back, and what belongs to the browser's own system (lists, questions, choosing a file) is drawn by the app. The owner used it on his own phone, on Wi-Fi and on the mobile network, and would use it as it is now. It took three versions to get there: what a program measured was already good when a hand still found it bad.

Run on 31 December 2026 with Chromium 156 in a container of its own, 1 GB at most, and a Pixel 10.

|Added network|From a touch to its effect|From nothing to the first picture|
|---|---|---|
|None|62 to 68 ms, at worst 98|1.3 to 1.6 s|
|4G, 50 ms there and back|about 130 ms, at worst 175|1.6 s|
|A bad line, 300 ms and 50 KB a second|about 660 ms, at worst 748|2.6 to 3.1 s|

On the phone itself, with the version before the last: 140 ms on Wi-Fi, 158 on the mobile network. Scrolling there runs at 97 to 120 movements a second. The browser takes 180 to 210 MB. A page that stands still uses no data, one that is read about 10 MB a minute.

## What was walked through

- A form filled in as a phone's keyboard does it: a word that grows while it is composed, an accent and a space added by the keyboard, a word already written that is corrected, an emoji, a list, a file and a question of the page.
- Two quick swipes down and one up, looked at picture by picture: never a step backwards, and at the end the page and its picture are in the same place.
- Thirty touches in a row, all on the right button.

## What was learned

- **The phone scrolls by itself.** Asking the browser to scroll and waiting for the pictures feels slow at any speed. So the phone has a small picture of the whole page, scrolls it as its own, and each sharp picture is laid where the page was when it was drawn. Moving the picture under the finger by hand, tried before, was worse than nothing: it jumped back when the finger left.
- **The keyboard rewrites, it does not only add.** Sending letters one by one gave "NiccoloNiccolò". The phone keeps a copy of the field and sends which part changed, and into what.
- **Never a touch while the page is photographed.** For that moment Chrome changes the scale, and a touch lands at half the distance, on something else. It would press the wrong button on a real site. Touches and photographs now take turns.
- **It starts light and becomes sharp** when the line shows it can. On a slow one the pictures are light while something moves, and a sharp one follows in 4 to 5 seconds.
- **A phone opens its keyboard only inside the touch,** so the places of the fields are sent before anybody touches them. The mouse that is imitated after a touch has to be refused, or the keyboard closes.
- No graphics server is needed: Chromium draws without a window.

## What this does not prove

Azure is still to try, with its own time to start and its costs. A part of a page that scrolls inside the page is not handled yet, nor are the fields inside other sites' frames. A whole desktop, sound and video calls are another thing. Whoever watches a page sees what is on it: covering a password already written there is a separate job.

## Run it

`docker build -t vera-next-watch . && bun main.ts`. It needs Docker, Chrome and Bun and costs nothing. A word runs one check: `form`, `touch`, `scrolls`, `minute`.
