# Move a job to another computer

**Question.** Can a job start on a laptop, go on in the cloud and come back, with nothing lost and nothing done twice, even when the first computer disappears in the middle of a step?

**Answer.** Yes, between two containers and between two real computers, a Mac and a Linux server joined by an ordinary network.

Run on 30 and 31 December 2026, on omp 19.9.0 and 19.9.1. The model is scripted, so the runs repeat and cost nothing.

## Between two containers

|Case|What was seen|
|---|---|
|The computer is switched off during a command|At work again on the other one in under 3 s. First message, picture, long output set aside, changed and new files are all there. Ignored folders stay behind|
|The lid closes for a moment|Nothing changes, the job goes on|
|The lid closes and the cloud takes over|When the laptop wakes, its copy is stopped in under a tenth of a second (65 and 84 ms). What it had written after the last save is kept and joined with the cloud's work|
|The same line changed in both places|Noticed by git. It must become a question to the person|
|A mail sent after the last save|The server wrote it down before sending. The job is told when it comes back. Any mail to the same person, even in other words, waits for a confirmation. Other people are not affected|
|130 photos copied ahead, lid closed halfway|What had arrived stays, the rest leaves later, none twice|

## Between a Mac and Linux

|Case|What was seen|
|---|---|
|The Mac is switched off during a command|At work on Linux in 5.7 and 10.1 s, less than 0.2 of them for the files, the rest to start omp on a busy server. Then back on the Mac in 2 s. Conversation, long output, changed files, a name with accents and an executable file are all there|
|The lid closes and opens|A short sleep changes nothing. After a long one the Mac stops its copy within a second of waking, the network included, and the work of both is joined|
|130 photos of 3 MB|390 MB left the Mac in 24 and 34 s, 92 to 130 Mbit/s|

A save takes 0.2 to 0.6 s here, instead of 0.8 to 1.9: a small program (`there.ts`) lives on each computer and does everything there. Commands sent from outside were not an option, because those of macOS and Linux differ. The program runs inside omp's own binary, so nothing else has to be installed. Closing the lid and switching off were imitated by freezing and ending every process at once.

**Size and time of a save.** 1.6 to 21 KB for a normal step, 241 KB with a long output, 435 KB with a picture. 0.8 to 1.9 s, nearly all of it spent starting commands in the container: a program living there will be faster. Only the new part of the conversation leaves.

**Large files, by arithmetic.** 1.2 GB take 8 minutes at 20 Mbit/s and 1.6 at 100. So a job that needs them can move only once they have been copied, and the person has to see that.

## How it works

- `safe.ts` keeps four things on the server: the conversation file of omp, its folder of long outputs, its pictures, and the changed files as a git commit nobody sees. The person's own staging is not touched.
- One computer at a time owns the job. `watch.sh` runs beside it: a clock that jumps means the computer slept, so it freezes the job, asks the server whose it is, and lets it go on or ends it.
- On return the laptop's files, the cloud's files and the last shared save are merged by git.

## What omp does not do, and is ours

|Gap|What we do|
|---|---|
|A command cut in the middle disappears from what the model reads. omp prints a line on the terminal only|The server finds it in the saved conversation and tells the job to check before doing it again|
|Nothing stops two copies of the same job on two computers|One owner on the server, and the guard on each computer|
|Things done outside are known only to the conversation|They pass through the server, which writes them down first|

A program that sends something by itself, without passing through the server (a script with its own key, for example), escapes this. The product can only keep keys away from the computer.

## Not answered here

A lid that is really closed, and Windows, where a sleeping computer behaves in another way. Repositories without a common commit, submodules and large files in git. Whether each subscription accepts the same person from a cloud computer.

## Run it

`OMP_BIN=<real omp binary> bun main.ts` uses two containers and costs nothing. For two real computers, put the same version of omp, called `omp`, and `there.ts` in a folder of the other one: `OMP_BIN=<omp> REMOTE=<ssh name> REMOTE_DIR=<that folder> bun real.ts`. It writes only below that folder.
