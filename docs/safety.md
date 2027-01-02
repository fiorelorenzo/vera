# Safety and privacy

What an agent can reach, what it asks, and where your data and keys are, as the code on `main` does it. The exact table of what each system holds, with its gaps, is in the documentation at the top of [`crates/runner/src/lib.rs`](../crates/runner/src/lib.rs). None of this has had an outside security review yet.

## What an agent can reach

On macOS (Seatbelt) and Linux (bubblewrap) every process of a job runs behind a wall, with everything it starts.

| | |
|---|---|
| Reads | The system's programs and libraries, the programs on your `PATH` and in the usual toolchain folders of your home, the folder of the job, folders you chose to share. Not the rest of your files; on macOS it can still ask for their names, sizes and dates |
| Writes | The folder of the job, and its own session, cache and temporary folders |
| Internet | Open by default. The ports of mail are asked |
| This computer and its local network | Asked first in Auto and Ask. Yolo opens them without asking and records it: other programs on this computer and the devices of the network, not the ports of mail |
| Vera's own server and services on this computer | Never, in any mode and with any yes |
| A git project | The job works on a copy made from the last commit, and its commits come back on a branch. It can read the whole history of the repository, stashes and other branches too |

By default an agent works in `~/Vera`. A folder of yours is opened to it only by your choice on that computer; in a folder that is not a git project, it works on the files themselves. An agent may propose one of the folders you share, by name, with a card: it moves there only on your yes. A page it reads could make it propose one of your shared folders, which you then see and refuse or allow; it cannot make up a card for a folder you did not share or name.

Windows is not supported yet as a computer for agents: it has no wall. On a Linux system that cannot make the wall, every command and every write is asked, and so is each path outside the folder and each web address, and the app says why.

## What is asked

A conversation has one of three modes. Your default is chosen in settings.

| Mode | What it does |
|---|---|
| **Auto** (the default) | Reading and editing in the job's folder passes. A small model of your accounts looks at the rest and asks you in doubt. Messages, payments and publications are asked |
| **Ask** | Every command is asked. In a conversation where others write, every change to a file too |
| **Yolo** | Only messages, payments and publications are asked |

**What is shown is what is brought in or published.** The list of a copy's changes is read in your repository, from the commits the job made; what its folder holds and no commit does is listed apart and is no part of it. The job's commits go as they are only when they are a straight line that changes each listed file once and nothing else. Otherwise (a merge of its own, something added and then taken away, a file changed twice) Vera makes one commit with the files as shown and that one goes, so a history you were not shown, a secret taken back included, stays on your computer. A later publish replaces what Vera itself pushed to the job's branch when it must, and nothing anyone else put there. If your project's history was rewritten since the job began, nothing is merged or published until the job has taken the project in again. The list and the commit behind the press are made at one moment and the press accepts only that: if the job or your project moved since, or you are on another branch, it is refused and the list is made anew. Only your press brings commits into your project: it merges that commit into the branch you have checked out, with no hook, and leaves the project as it was on a conflict, on changes of yours it would write over, or while a merge of yours is under way. It refuses, and says why, where your git would run a program of the project by itself (a filter or a merge driver that names a script in it), since the job may have written it, and on projects that keep large files with Git LFS.

**Publishing** is always asked, in every mode: the card shows the title and text, the address your git sends to, the branch, the repository the pull request is opened on and, folded, the messages of the commits that go, and only that goes out, with your own git and no hook. `gh`, where it is installed, is told the repository and does not choose one. Your git may use a credential it keeps, and the system may ask you for it.

Auto and Yolo lower the risk and guarantee nothing: a send hidden deep in a project's own scripts can pass. Use Yolo on your own projects, not on code from strangers. The rules and what was measured are in [the permissions notes](../crates/runner/src/permission/README.md).

After three yeses to the same act, Vera proposes a rule that lets it pass without asking, for one agent in one folder of one computer, for 30 days. Only your yes to the proposal makes it, and Settings, Permissions, takes it back. There are no rules where others write.

A rule never silences what leaves. Nothing is proposed for what pays, writes to others or publishes, whether the command says so, a script it runs does, or the model that looks does; and a command a rule covers is still shown to that model with Yolo's one question, whether something leaves. A yes, a doubt or no model to ask means you are asked. That look takes about a second and costs about $0.00003 (measured for Yolo; with a scripted model, which answers at once, it added 3 ms).

A rule covers the very same command, or changes to one file. There is none for a command with a pattern, `cd`, an install, an expansion or a name outside the folder, nor a file rule that would remove or move a file, or for files that run by themselves later (hidden files and folders, hooks, CI, `Makefile`, `package.json` and the like). A command that has a rule is asked again when any code of the folder changed since your last yes. Code is told by the ending of its name or by being executable: what is installed (`node_modules`, `target` and the like), data and what is outside the folder are not looked at, so a test that reads data, or a script that takes commands from a file, runs with what is there. Only the scripts the command names or a known runner finds are read for what leaves; what those call is left to the model's question. In a folder with more than 5,000 files of code, or 32 MB of them, commands have no rules.

An agent that reads a page with hidden orders could send out whatever the job can read, because the internet is open. The wall itself does not let it read your model keys or your other folders. A service on this computer or your network could: Auto and Ask ask before reaching one, Yolo does not. Vera's own server and services on the computer are closed to jobs in every mode, on macOS and Linux. That does not hold for a server reached through another program that forwards to it, or a service the install did not declare.

## Keys and accounts

- A model account belongs to one person and is never shared or pooled.
- The server seals every credential with a key for each person or space, wrapped by a master key kept outside the database. Whoever runs the server, with the master key, can open them.
- A job gets a token that ends with its process and can only ask a model. The real key is added outside the wall.
- Passwords of websites are not stored yet.

## Who gets in

- With six numbers by mail or with Google. Whoever reads your mailbox can get in, so a new device is held for seven days, or until a device of yours says yes: it reads and writes conversations, and gets no connected account, no computer, no agent to make or put to work, no say over your devices or over how you get in. It joins no team by an invitation, and what it reads stays new on your other devices.
- What it can still do is read every conversation you can read, and write to people in your name. The hold does not hide your conversations.
- One address is sent at most ten sets of numbers a day, whoever asks, each good for five tries: at most fifty guesses of a million. Somebody who knows your address can use those up and keep a new device of yours from getting numbers that day. Your devices that are in, Google, your fingerprint and your recovery codes are not touched, and a device that is in gets its own five sets a day.
- Your mailbox is told of a new device, and your devices show a line you can act on. No key typed by chance answers it.
- The question says the name the new device gave, the system it says it runs, when it got in, and whether it did from the network you are on. No service places anybody on a map. The server keeps the system and the network address it came from only while the device is held, erases them at the yes, and after the wait when the next device gets in. The network is a hint and no proof: it is said only for addresses of the internet of the same family, not on a local network, and a phone company can put strangers behind one address.
- A fingerprint and the recovery codes let you in without the mail. Keep the codes: without the mailbox and without them there is no way back.

## Where your data is

Conversations, agents and accounts are on the server, in Postgres, with the database's own row-level rules as a second wall. Whoever runs the server can read conversations: they are not end-to-end encrypted. The app keeps an encrypted copy on the device. Model providers receive what an agent sends them, under their own terms.

**The files a job changes** stay on the computer that ran it. When its turn ends the server is told their names, how many lines each gained and lost, the agent's description of the change, the names of the files no commit holds, and the branch of its copy: that is kept with the conversation. The content of a file crosses the server only when someone opens it, is shown only to the person whose conversation it is, and is deleted from the server about a minute later, whether anyone read it or not. With the computer off only the list is there, and the app says so. The runner keeps a copy of each file of a folder that is not a git project as it was before the job first wrote it, so that the change can be shown, in Vera's own data folder.

On the [one-Mac install](install-mac.md) the server is your Mac, and a copy of Vera's data folder holds the keys together with what they lock.

There the app and the computer's runner reach the server at a `localhost` address, over plain HTTP. While Vera is not running, another user signed in to the same Mac could listen on that port and be sent the session token of the app or of the computer. Closing it means both speak to the server only through a socket in a folder that only you open, as the sign-in with no account already does: that is not built.

## Files

A file is attached in a conversation, up to 25 MB, ten to a message, and 2 GB or 10,000 files kept for each person. The app says a file is too large before it sends anything.

| Where | For how long | Protected how |
|---|---|---|
| The server, in Postgres | As long as the conversation | Row-level rules like the words: its writer, and who can read the conversation once a message holds it. Not encrypted beyond what the database is |
| The device that attached it, and one that opened it | Until you sign out | Sealed with the key of the copy |
| The folder of the job, on the computer that works on it | Until the job leaves that computer | Plain files in `vera-files/`, which git ignores. The agent and whatever it runs can read them |
| A file you open, save or drag out | Saved files stay; the others go when the app starts again or you sign out | Plain copies, made for the program that reads them |

Nobody else reads a file unless you share its conversation. A file goes to the model's provider when the agent reads it, and a picture as soon as you send it. One sent before any message is deleted after seven days, the next time you send a file.

The name and the kind of a file are never trusted. The server takes the name apart and decides the kind from the bytes, the computer writes it only inside the job's folder and through no link, and the app never opens or runs one by itself: a picture is drawn, a PDF is opened only when you press it, and anything else is only saved. An agent gives you a file only from its job's folder or its temporary one.

## Reporting a problem

Privately, as [SECURITY](../SECURITY.md) says.
