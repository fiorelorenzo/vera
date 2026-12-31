# One interface on desktops and phones

**Question.** Can the same interface and the same Rust part run on Windows, macOS, Linux, iPhone and Android with [Tauri](https://tauri.app), and stay smooth with a long conversation, a large diff and a terminal that never stops?

**Answer.** Yes, keep Tauri 2 everywhere. The same code runs on all five, with one correction for the iPhone's keyboard and one for a Linux without a graphics card. No line was written twice.

Run on 31 December 2026 with Tauri 2.13. The app measures itself: a conversation of 10,000 messages kept in SQLite on the Rust side, an answer that arrives 60 times a second, a diff of 5,000 lines and 40 terminal lines for every picture.

|Where|From start to the conversation|Pictures a second|Worst single wait|Memory|Size|
|---|---|---|---|---|---|
|Windows, GitHub's computer without a graphics card|0.6 s, 7 s the very first time|64|16 ms|126 MB|10.5 MB|
|Linux, a busy server without a graphics card|1 to 2 s|52 to 89, terminal 33 to 50|141 ms|290 MB|10 MB|
|iPhone 17, simulated|0.8 s|60|34 ms|not measured|not measured|
|Mac with M4|0.4 s, 2.6 the first time|60|24 ms|175 MB|9 MB|
|Android 17, a real Pixel 10|0.2 to 0.3 s, 0.5 the first time|120|25 ms|185 MB|10 MB|
|Android 16, simulated Pixel 9|0.2 s, 0.7 the first time|58 to 60|17 ms, 100 just after the phone was switched on|93 to 110 MB|10 MB|

Ten thousand messages enter the page in 40 to 140 ms. On the real phone its keyboard was used too.

## What was learned

- **On Linux without a working graphics card, WebKitGTK draws 5 to 24 pictures a second.** Chrome, in a window on the same imitated screen, draws 37 to 60. One setting (`WEBKIT_DISABLE_DMABUF_RENDERER=1`) brings it to 52 to 60, with a third less memory. The trial app switches it on for every Linux, which is not a decision for the product: with a working graphics card it was not tried, and there it could make things worse. It is also the known remedy for NVIDIA, not tried either.
- **The iPhone's keyboard breaks a page made for a browser.** The system leaves the page as tall as before and pushes it up, and the field ends under the clock. The page has to be made shorter and put back. The bar with arrows above the keyboard goes away with a setting of Tauri. On Android the same code works.
- **Coming back to the app** finds the conversation and the field where they were, on both phones.
- **Tauri 3 will bring its own Chromium** to desktops, as a choice. Today it is an alpha: about 140 MB to download and 700 MB of memory in a published measure of another project, which went back to a native app because it had to follow Chromium's security fixes by hand. It stays a way out if WebKitGTK is not enough, because the page would not change.

## What this does not prove

The real phone is a recent and strong one: a cheap Android is still to measure, and so are an iPhone in the hand and the battery. Linux with a graphics card, with NVIDIA and with Wayland, voice through the Rust side, and notifications sent from a server, which need the accounts of Apple and Google, are still to try.

## Run it

`npm install && npx tauri icon icon.png && npx tauri dev`. The measures start by themselves and are printed after `ONE_APP`; with `ONE_APP_STILL=1` the app is only to be used. Phones: `npx tauri android init` or `npx tauri ios init` first.
