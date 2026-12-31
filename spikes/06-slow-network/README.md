# The app on a slow network

**Question.** Can the app feel immediate on a phone when the network is slow, disappears and comes back?

**Answer.** Yes. What the person does is shown from the phone itself, and the network only confirms it. Four rules are enough: a copy of the conversations on the phone, a number on every event, a key on every message, and terminal letters shown before the computer answers.

Run on 31 December 2026 in Chrome with the size of a phone, on a network with 300 ms more there and back and 50 KB a second.

|What the person waits for||
|---|---|
|Opening a conversation already on the phone, 2,000 messages kept|58 to 80 ms, at worst 108 ms|
|The same on a new phone|0.9 s to read it, 8 s for the whole copy in the background|
|Seeing a message just sent|about 10 ms, at worst 26 ms|
|Seeing a letter typed in the terminal|10 ms, against 334 ms waiting for the computer|

With the machine very busy, opening took up to 630 ms. The network plays no part in it.

## What was walked through

- 40 messages sent during 8 interruptions, two of them silent, as in a tunnel: all arrived once and in order, and the copy on the phone had no hole.
- A message written without network, then the app closed: it was there when the app opened again, and left by itself, once.
- In a real `bash`: a word corrected before the computer had answered, a password that never appeared on the screen, and the connection falling in the middle of a word.

## What was learned

- **One number for everything the phone has seen.** After any interruption it says that number and gets what is missing. An event that would leave a hole is refused and asked again.
- **What waits goes first.** A message written in the very moment the connection comes back overtook the ones that were waiting. The first runs did not show it. Now nothing new leaves until the queue is empty.
- **The message is written on the phone before it leaves, with its key.** When an answer is lost it is sent again, and the server recognises the key.
- **Silence is not a working connection.** In a tunnel nobody says that the line is dead. The app asks after a second and a half of silence and connects again after four. The first version cut lines that were only slow, so what counts is any piece that arrives.
- **On a new phone the open conversation comes first,** and the rest follows.
- **The terminal guesses only after the computer has shown it repeats letters,** and stops at every new line. That is why a password does not appear. Keys are numbered too, so that none is typed twice.

## What this does not prove

It is Chrome on a computer, not the app on a phone: the phone's keyboard, the battery and an app stopped by the system were not tried. In the product the copy lives in the Rust part of the app, with the same rules. The terminal guesses only at the end of a line: programs that take the whole screen show the real answer and nothing else. The copy is not encrypted here and has to be in the product.

## Run it

`bun main.ts`. It needs Chrome and Bun and costs nothing. A word as argument runs one check, for instance `bun main.ts terminal`.
