# Move a job to another computer

**Question.** Can a job start on a laptop, go on in the cloud and come back, with nothing lost and nothing done twice, even when the first computer disappears in the middle of a step?

**Answer.** Yes, between two containers with different users and folders, on omp 19.9.0. Two real computers and real subscriptions have not been tried.

Run on 30 December 2026. The model is scripted, so the runs repeat and cost nothing.

|Case|What was seen|
|---|---|
|The computer is switched off during a command|At work again on the other one in under 3 s. First message, picture, long output set aside, changed and new files are all there. Ignored folders stay behind|
|The lid closes for a moment|Nothing changes, the job goes on|
|The lid closes and the cloud takes over|When the laptop wakes, its copy is stopped in under a tenth of a second (65 and 84 ms). What it had written after the last save is kept and joined with the cloud's work|
|The same line changed in both places|Noticed by git. It must become a question to the person|
|A mail sent after the last save|The server wrote it down before sending. The job is told when it comes back. Any mail to the same person, even in other words, waits for a confirmation. Other people are not affected|
|130 photos copied ahead, lid closed halfway|What had arrived stays, the rest leaves later, none twice|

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

Two real computers with a real network. macOS and Windows, where a sleeping computer behaves in another way. Repositories without a common commit, submodules and large files in git. Whether each subscription accepts the same person from a cloud computer.
