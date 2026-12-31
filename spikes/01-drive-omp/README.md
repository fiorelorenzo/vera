# Drive omp from our own program

**Question.** Can a Rust program run omp through everything a job needs, and can two jobs talk even when they are on different computers or one of them is closed?

**Answer.** Yes. omp 19.9.0 does all of it over its RPC protocol, plus a small extension of ours (`bridge.ts`) for what RPC cannot do.

Run on 30 December 2026, Linux, omp 19.9.0. Twelve checks use a scripted model, so they repeat the same way and cost nothing; one uses a real model on real code.

|Check|What was seen|
|---|---|
|Starts|Ready in about 2 s, with a session id we choose|
|Permission|`Approve`, `Approve write for this session`, `Deny`. A refusal writes nothing. The request names the exact call|
|Question|Arrives as a form in HTML; the answer reaches the model|
|Messages while it works|One enters the work, one waits its turn, one is taken back|
|Stop|25 ms, and the command really ends|
|Words that look like commands|`/`, `!`, `$` and `@file` reach the model as written and run or open nothing, through the extension|
|Helpers (subagents)|Three in parallel, each followed live, one guided, one stopped. A stopped one can be resumed|
|Background work|A command the job waits for wakes it when it ends|
|Servers|One stays up between turns, is listed and stopped|
|omp's own messages|Work between two live sessions of one computer|
|Our messages|A closed session with a separate home is reopened, reads and answers in 1.3 s, and still remembers its past|
|Crash|Killed in the middle of a command: same session, past intact, working again in under 2 s|
|Real turn|`claude-haiku-5-5` repaired a failing test in 9 s, list price 0.007 dollars|

## Messages between jobs

omp has its own messages between sessions (`task.crossInstance`). The product does not use them, and switches them off:

- they stop at the computer: they go through a local daemon and address a process number;
- a closed session cannot be reached;
- every session sees every other one of that computer, in any project. Two clients on one laptop would be visible to each other.

Instead every job gets a tool, `message_job`. The server knows who is calling, decides whether the two jobs may talk, stores the message, reopens the other job if it is closed and hands the message over through the extension. It enters the conversation as a message from another job, never as the person's words, and says that it is information and not permission. The wall between projects is in the server: the check asks a job of another project and is refused.

A message that asks something wakes the job. A note that asks nothing waits there and starts no turn, so it costs nothing until the job works again.

## What RPC does not do, and is ours

|Gap|What we do|
|---|---|
|A prompt starting with `/`, `!` or `$` is a command|`/say {json}` in the extension delivers it as plain words|
|`@name` in the person's words opens that file by itself|The extension puts an invisible joiner before every `@` and takes it out before the model reads. The check compares what the model received, also in the middle of the work. The queue and the transcript of omp keep the joiner: the app adds it when it takes a waiting message back and removes it when it shows one|
|No list of what runs behind a job|`/job-report` in the extension|
|A command left behind with `&` is not work in progress: omp calls the job finished while the process still runs, and its end wakes nobody|The app must show it as still running and tell the job when it ends|
|The list of helpers forgets the ones that finished|Our own record, from the events|
|Protocol runs start with several settings switched off (advisor, memory, isolation among them)|Every job starts with an explicit settings file|
|`agent_end` is not the end: `session_settled` of the same turn follows, and is easily taken for the end of the next one|The app waits for `session_settled` before it calls a turn finished|
|The Rust client blocks its thread|Fine for a trial. The product needs an async one, or a thread per job|

## Not answered here

Moving a job between two real computers (the next trial), images, settings and sign-in, Windows and macOS, many jobs at once. "Another computer" above means another home folder on the same machine.

One start, across all the runs, failed because omp could not create a worker thread, on a machine that was short of memory. The product must retry a start.
