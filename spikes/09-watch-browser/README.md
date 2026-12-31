# Watch and use the agent's browser from a phone

**Question.** Can a person watch the browser an agent is using, take it in hand from a phone and write with accents, without a remote desktop?

**Answer.** Yes. The page leaves as pictures, touches and text come back, and what belongs to the browser's own system (lists, questions, choosing a file) is drawn by the app. On an ordinary mobile line a touch shows its effect in a fifth of a second.

Run on 31 December 2026 with Chromium 156 in a container of its own, 1 GB at most, on a busy computer.

|Added network|From a touch to its effect|
|---|---|
|None|94 to 147 ms|
|4G, 50 ms there and back|about 200 ms, at worst 240|
|A bad line, 300 ms and 50 KB a second|about 670 ms, at worst 705|

|What the person looks at|Data in a minute, 4G|On the bad line|
|---|---|---|
|A page that stands still|none|none|
|Reading, a long scroll every 3 seconds|10 MB|2.4 MB|
|A page that never stops moving|11.5 MB, 19 pictures a second|3 MB, 5 pictures a second|

From nothing to the first picture 2.6 to 9 seconds, depending on how busy the computer was. The browser takes 180 to 210 MB with one page, once 440.

## What was walked through

- A form filled in through the phone's page: accents, an emoji, a correction, a word the keyboard is still composing, a list, a file and a question of the page. The site received exactly that, three runs in a row.
- The same page in Safari on a simulated iPhone, with its own keyboard: "Niccolò Però" arrived right.

## What was learned

- **No graphics server is needed.** Chromium draws without a window, so there is nothing to install beside it and nothing else that can be seen.
- **The next picture leaves when the last one has arrived.** A slow line gets fewer pictures and never old ones. It is also why data goes down by itself.
- **A phone opens its keyboard only inside the touch.** Asking the page whether the point is a field would be too late, so the server sends the places of the fields together with the pictures.
- **After a touch comes an imitated mouse,** which takes the cursor away and closes the keyboard. It has to be refused.
- Pages are laid out for a phone's width, so nobody has to enlarge a computer's page to read it.

## What this does not prove

No real phone and no real mobile line: the network is imitated and the iPhone is simulated. Azure is still to try, with its own time to start and its costs. A whole desktop, sound and video calls are another thing. Inside other sites' frames the places of the fields are not known yet. Whoever watches a page sees what is on it: covering a password already written on the page is a separate job.

## Run it

`docker build -t vera-next-watch . && bun main.ts`. It needs Docker, Chrome and Bun and costs nothing.
