# Product and architecture

How Vera is made and why. The trials it refers to are in `spikes/`, each with its own README.

## What it is

An assistant that does a professional's work: conversations, software development, mail and calendar, on the person's own machines or on a cloud computer. People see named agents and pieces of work, never a terminal. It is a new product. It is not a fork.

## Decisions

| Topic | Decision |
| -- | -- |
| Audience | Open source, open to everyone. Entry by invited groups first, then free registration |
| Clients | Desktop (Linux, Windows, macOS) and phone (iOS, Android). No web version and no PWA |
| Desktop | Tauri 2 |
| Server | Rust. The accounts trial of 31 December 2026 confirmed it: passkeys, outside accounts, invites, two separate spaces and a device took about 600 lines. Company sign-in and a sign-in for other apps are not in it, and would come from a ready identity service |
| Engine | omp is the only engine, for the assistant and for code, through its RPC mode |
| Settings | Every useful omp setting is set in the app, models and plans per role included. Nobody uses a terminal |
| Accounts | Every provider that omp supports, for everyone. An account belongs to one person and is never shared or pooled, and one provider can be switched off without a release |
| Memory | One memory per person across all their work, plus a team memory |
| Hosting | Azure, all in Terraform. Everything is built to run on managed services without changes |
| Code | [letsrebase/vera](<https://github.com/letsrebase/vera>), public. Since 31 December 2026 `main` is this product and `legacy` is the first Vera, which gets urgent fixes only. Tags `v*` and images `vera-*` belong to `legacy`, ours are `app-v*` and `app-*` |
| Browser | Our own tool. The agent never pretends to be a person |
| License | AGPL-3.0: whoever offers it as a service publishes their changes |
| Automatic merge | Off by default. Whoever administers a repository turns it on for that repository |
| Languages | Everything is multilingual from the first version, starting with Italian and English |
| Design | Decided in detail before building, in [the experience](experience.md) |
| Appearance | No fixed character. Each person chooses the look of their agents |

## What is built

As of 2 January 2027, on `main`. There are no releases.

| State | Parts |
| -- | -- |
| Built | Getting in on one's own Mac with a name and no account; server with accounts, invitations, getting in from inside the app with six numbers by mail or an outside account, the fingerprint, devices and recovery codes; the ordered event log with row-level security; the vault, with its master key in a file; sign-in to the providers of omp that a server can hold; the runner joined to a server on macOS and Linux, behind a wall that keeps Vera's own server and services out of reach; omp 19.9.1; permission modes; files and pictures in a conversation, both ways; the desktop app (getting in with or without an account, the yes to a new device, Today, chats and jobs, steps, permissions and questions, search, devices, model accounts, new agent); what a job changed, seen beside it, commented line by line, brought into the project and published (the list is kept on the server, a file's content crosses it only while looked at, comments travel as messages and the agent answers them with a tool); install, update and removal on one Mac, with an optional signature; `vera-line` for development |
| Being built | A live first screen; animated waiting; a model for each kind of work |
| Not built | Opening a new device with a code shown by the old phone, and proposing an account to whoever has none (both decided on 2 January); hosting on Azure, cloud computers and the agent's browser (tried in `spikes/` only), the app on a phone as a product, a wall on Windows, the settings pages beyond those named above, mini apps, the assistant's connections to mail and calendar, team screens, projects and cards, signed downloads |

## Principles

1. **One interface, one core.** Every client uses the same React interface and the same Rust core. Code for one platform is an exception with a reason.
2. **The server owns the state.** Clients and runners can disappear at any moment and nothing is lost.
3. **One runner everywhere.** The same program runs on a laptop, a server and a cloud computer.
4. **People never share a process.** Each active conversation has its own omp process, inside its owner's machine or sandbox.
5. **Nothing stays on without a reason.** Idle work costs storage, not compute.
6. **Few parts.** A new service needs a reason a module cannot satisfy.

## Architecture

```mermaid
flowchart LR
  D[Desktop app] --> S
  P[Phone app] --> S
  subgraph AZ[Azure]
    S[Server: access, jobs, tools] --- DB[(Postgres)]
    S --- F[(Files)]
    S --- A[Account service]
  end
  R1[Own machine: runner + omp] --> S
  R2[Cloud computer: runner + omp] --> S
```

* **Apps.** React inside Tauri 2 on desktop and phone. The Rust core holds the local copy of conversations, the connection, the keychain, notifications and native audio. Confirmed on simulated phones on 31 December 2026.
* **Pages still served by the server.** Sign-in return, invitation, terms and privacy. They are pages, not a web client.
* **Server.** One Rust program with three roles: access (sign-in, spaces, live events), jobs (schedules, queues, starting and stopping computers), tools (connectors, secrets, approvals, audit).
* **Account service.** A small TypeScript service on omp's own `pi-ai` library, on the same omp version as the runners. It signs people in, by one way for each provider that we choose ([table](../services/accounts/README.md)), renews and speaks each provider's language, and keeps nothing; the device the person is at hears the browser come back and serves the page it ends on; it runs each account's calls in a process of their own, which reaches public addresses only. The server keeps provider credentials sealed per person and gives runners limited, revocable tokens. The provider list comes from omp, so a new provider appears with an omp update.
* **Data.** Postgres with row-level security as a second wall. Every record has one owner space: personal, organization or team. Conversations are an ordered event log.
* **Runner.** Installed as a per-user service, connects outward, keeps a local journal, pins one omp version, sandboxes commands.
* **Cloud computers.** Azure Container Apps Sandboxes behind a `Computer` interface, with E2B in the EU as the replacement. The browser is described in its own section below.

## What the experience asks of the architecture

The design fixed behaviours that need a part of their own. The behaviour is described in the experience. This table says what has to exist underneath.

| Behaviour | What has to exist |
| -- | -- |
| Mini apps in the chat, beside it and in Today | A registry of typed mini apps: schema of the content, allowed actions, folded and undone states. The model fills the content, the server runs the action. The same item appears in the chat, in Today and in a notification |
| Confirmations and trust | One approval service for the chat, Today, the phone and the tracker. It binds an approval to one exact action and counts identical approvals to propose autonomy |
| Any setting from the chat | One registry of settings with name, accepted values, scope and whether a change gives more power. Pages, search and agents use it. A change counts only when it comes from the signed-in person's message |
| Same settings on every machine | Values and exceptions for one machine kept by the server, passed to omp as extra configuration with `--config`, never written over the person's files |
| Next message with Tab | A request to a small model at the end of a turn, made by the server, since RPC does not expose omp's own. Word completion goes through RPC |
| Reviewer's notes with an outcome | A tool of ours that lets the agent close a note, and a check that the line still exists. The reviewer is switched on for the runs that need it |
| Passwords | A vault with two locks for each entry, a filler separate from the agent's tools, a browser isolated from the agent's shell and files. An independent security review before anyone else's passwords are stored |
| Watching and taking over the browser | A live stream of the page with the agent's pointer, one holder of the control at a time, and recorded steps kept 30 days with passwords covered |
| Notifications | An event log with one level for each kind and person, silence rules, and answers accepted from the notification |
| Initiative | A job that reads every source of one person, writes proposals visible to that person alone, and never moves information between teams |
| Repeated work | Schedules, events and page changes in one queue, with a trial run that sends nothing |
| Mail signature | A block that belongs to the account and is added by the server when the mail is sent, in HTML and in plain text. The model never writes it |
| Calling an agent from any program | A shortcut registered by the desktop app, a small window that opens before the main one, a widget on phones. It speaks to the same conversation |
| Warning before a limit | The share of the window used, its pace and an estimate of the work left. The estimate is shown as such |
| Side question on a text | One request with the selected passage and its place, no tools that write, kept out of the conversation until moved there |
| Closing the app | The runner is a service of the user and lives without the window. It reports what runs, stops at a safe point on request and can keep the computer awake |
| First job written on the site | The page keeps the text in the visitor's browser and hands it to the app when it opens. It is shown, never started |
| Voice in every field, voice answers | Audio taken by the app, not by omp: omp's dictation reads the microphone of the machine where omp runs, which in the cloud has none. Text made on the device where possible, by a model of ours elsewhere. On a computer the local models omp already offers can be reused |
| Two ways of talking | Chained: speech to text, the run of the chosen model, text to speech, each replaceable. Direct: an audio model that calls the agents as tools. Both write to the same conversation log. The models are chosen by a comparison when this is built |
| Shortcuts | One table of actions and keys per computer, registered by the desktop app, with a check that each is free |
| A talk without hands | omp's live voice, which accepts audio from the app over WebRTC and hands the work to the same session. It runs on a sign-in of the person or a server of ours. The Linux version of Tauri lacks WebRTC, so there the audio needs another way. To prove |
| Seeing the screen, recording a meeting (later) | Native capture with the system's own permission: Core Audio and ScreenCaptureKit on macOS, WASAPI on Windows, PipeWire on Linux, ScreenCaptureKit on iPhone from iOS 27, MediaProjection on Android, which asks every time and does not give the audio of calls |
| The complete editor | An editor service opened beside the chat, reading and writing the same file area. Collabora Online is the first to try |
| Shared agents | Each request carries who wrote it. Tools run with that person's access or with an access of the team, never with the owner's |
| Agents of several people | A conversation between two spaces, held by the server. It has participants, the kinds of information each side allows, a maximum number of messages and a log for both. Messages among one person's agents are not sent to the other side. The run that reads the other side's words has no credentials and cannot send: it proposes, and a separate check names the sharing rule that allows it or asks the person. A yes is verified by code |
| No connection, slow connection | A local copy of the conversations and a queue of outgoing actions in the Rust core, each with its own key so that sending twice does nothing twice. A confirmation given offline is bound to the exact content the person saw and stays "not sent yet", never approved. If that content changed, expired or was answered elsewhere, the server drops it and asks again, showing only what changed |
| A model or a limit that stops | The server changes to the reserve or stops the run at a safe point, records the reason as an event, and resumes from there |
| Limits in money | Every request records how it is paid: subscription, API key or included usage. Only the last two add to a spending counter and can meet a limit. omp prices every request at list price, subscriptions too, so its cost cannot be used as spend without this mark |
| Detail of the changes | At the end of a card the agent writes a structured report: changes by subject, files, choices with their reason, warnings, and the proof of each point of the description. It is stored with the card |
| Projects and cards | A tracker interface with Linear first, then GitHub and Jira, and our own store when there is none. States, dependencies, phases and evidence of each card, one isolated copy of the code for each, a queue that merges one at a time |
| Choosing where a job runs | A placement service on the server, described below. The runner of each computer reports what it has: allowed folders, programs, power, whether it is on and free |
| A job that changes computer | The conversation and the changed files saved after each step, the files it reads copied ahead while it works, one holder of the job at a time, resumption from the last saved step, never repeating an action whose outcome is unknown |
| Projects of any kind | A record with goal, state, decisions, materials and things to do, each with author, date and source. Materials are references read live with the access of whoever linked them |
| Calendar and spending of a project | Stages, dates and amounts are records with source and author, never numbers written by a model in a text. Sums are done by code. The same invoice is recognised by sender, number and amount |
| Sharing with a guest | The server builds the guest's view from the parts opened to them. What is closed is not sent. A guest has no agent and no tool |
| Consent to the cloud | A record for person and project: which folders, when, by whom. Checked by the runner before copying a file and by the server before accepting it |
| Search everywhere | One index in Postgres, by words and by meaning, filled from the event log and from linked materials. The access of the person is part of the query. The answer on top is written by a small model from the first results only |
| Taking data away and deleting an account | One register of every place that holds data of a person, used by both the export and the deletion, so a new store cannot be forgotten. Deletion stops runs and sessions at once and erases after the waiting time. Backups follow their own expiry, stated on the page. |
| What an administrator sees now | A view of running jobs by place that carries person, place, time and cost, and carries title and project only for work of the team. The server leaves the rest out, not the app |

## Browser and computers

Researched on 30 December 2026 and measured on a server.

**There is no ready browser made for agents that is light, draws the page and can be handed to a person.** The light ones (Lightpanda, Obscura, Moli) use 2 to 4 times less memory than Chromium in independent tests, but in a test of 19 November all three failed a sign-in page that Chromium passed. Lightpanda draws only text and boxes. They suit reading, not acting with someone's account.

**Three levels, the lightest that can do the job.**

| Level | When | How |
| -- | -- | -- |
| Read | A public page | A plain request, no browser. In one test it was enough for 23 pages out of 30 |
| Act | Forms, sign-ins, purchases | Chromium, started when needed and stopped after. The app shows only the page and draws the interface around it. On signed-in sites it runs as a normal browser, with a window on a virtual screen. The version without a window is for public pages |
| Whole screen | A program that is not a web page | A Linux desktop streamed to the app, only when opened |

| Weight | Measured | What it means |
| -- | -- | -- |
| Chromium with a window, no page open | 427 MB | Weight while signed-in work runs |
| Chromium with a window, real page | 696 to 875 MB | The same, on four public sites |
| Chromium without a window, no page and real page | 149 MB, 348 to 447 MB | Weight for public pages |
| Five jobs of one person | 1,288 MB in five browsers, 744 MB in one with five spaces | What sharing one browser among a person's jobs saves |

Memory was measured with Chrome 158 on a server, the five jobs with a synthetic page. Memory stays low by stopping the browser when idle, using one browser for all the jobs of a person and keeping no profiles.

* **One browser for each person, never shared between people.** Jobs of the same person use separate spaces in it.
* **An access is a sealed packet for each site**: cookies and local storage, more only when a check at connection time shows that the site needs it. It is lent to one job at a time. A site that does not work this way gets a small folder of its own.
* **The agent never holds the browser's control channel.** It asks for actions. In a test a second connection to that channel read a typed password.
* **View.** Pictures of the page through our own server on the connection the app already has, and input sent back as text and touches. No WebRTC: the Linux version of Tauri lacks it and Azure's entry point does not carry it. Lists, files and dialogs are not part of those pictures, so the app draws them.
* **Whole desktop.** Selkies, with noVNC as fallback. In a test by others it used 4 Mbit/s against 179 and answered in 53 ms against 83.
* **Sites that refuse the cloud.** A separate window of the Chrome or Edge installed on the person's computer. Never a disguise, never a solved captcha. On a site that forbids agents the work never runs in our cloud, the agent does not hide what it is, and it stops when a site objects.
* **Google.** Mail, calendar and files go through the official connection. Google may refuse a sign-in from a controlled browser.

### How a browser job runs

```mermaid
sequenceDiagram
  participant A as Agent (omp)
  participant G as Gateway (ours)
  participant V as Vault
  participant B as Chromium
  participant P as Person's app
  A->>G: open site, press, write
  G->>B: start if off
  G->>V: access for this site
  V->>B: cookies and storage of that site only
  G->>B: action, after the rules allow it
  B-->>G: text of the page, picture
  G-->>A: text of the page, passwords removed
  G-->>P: live pictures
  P->>G: takes control
  G--xA: actions refused
  P->>B: touches and keys, through the gateway
  G->>V: updated access, sealed
  G->>B: space deleted, browser off when idle
```

1. The agent asks for an action. It never talks to Chromium directly and never holds its control channel.
2. The gateway applies the rules: which agent may use which site, what needs a confirmation, who holds the control.
3. Chromium runs in a sandbox of its own, one for each person, separate from the one where omp runs commands. Each job gets a separate space in it.
4. The vault opens the access of that one site inside the space. A password, when needed, is written into the field by the filler, not by the agent.
5. The person sees pictures of the page and sends touches and text. Lists, files and dialogs are drawn by the app.
6. At the end the updated access is sealed again, the space is deleted, and the browser stops after a short idle time.

On the person's own computer the same gateway drives a separate window of the installed Chrome or Edge, with a folder of its own. It never opens the person's normal profile.

### How a cloud computer lives

| State | What is on | What is paid |
| -- | -- | -- |
| None | Nothing. Conversations and files are on the server | Storage |
| Working | A small virtual machine with omp, the shell and the files of the job | Time |
| Sleeping | Memory and disk saved, wakes at the next message or schedule | Storage |
| Closed | Files saved to the server, machine deleted | Storage |

It is started from an image that already has omp and the tools. A job that only talks, searches or writes a mail does not need one of its own. Our server decides when it sleeps, because Azure looks only at incoming traffic and could stop an agent in the middle of a job. The desktop with windows starts inside it only when a program needs a screen: the agent looks at pictures of the screen and moves the pointer, the person sees the same screen and can take over.

A connected computer runs the same program as a service of that user. It opens the connection towards the server, so no port is opened. Folders are visible only when chosen. The work goes on when the app is closed.

None of this has run on Azure yet. Time to wake, cost of a sleeping machine and Chromium inside the sandbox are the first spikes.

**To prove before building:** real sites with the sealed access, start time in a cloud sandbox, the desktop stream behind Azure's entry point.

### How the place of a job is chosen

1. The model describes what the job needs: folders, programs, duration, repetition, power. It never chooses the place.
2. Code removes the places that are not allowed or not possible: rules of the team, folders that must not leave a computer, computers that are off, sign-ins that do not work there, limits in money.
3. Code orders the ones left by the person's preference, then cost and load, and stores the reason shown to the person.
4. If none is left the job waits and says why.

**Moving.** A job moves between two steps, never in the middle of one. The server gives the job to one runner at a time with a number that grows at each move, and refuses anything sent with an older number, so a laptop that wakes up cannot write over the work of the cloud. Actions outside, such as a mail or a payment, carry their own key and are not repeated. If a computer disappears in the middle of a step, the job resumes from the last saved step.

**Files copied ahead.** A computer that is closed can no longer send anything. So a job that may move declares the files it reads, and the runner copies them while it works, only from folders allowed to leave that computer and within a size limit. The job says how far the copy is. If a needed file was not copied, or may not leave, the job does not move: it waits for that computer and says which file it needs.

**Actions with an unknown outcome.** Before a mail, a click that sends, a publication or a payment, the server records the intention, and afterwards the result. On resumption an intention without a result is never repeated by itself. The outcome is looked up where the service allows it, for example in the sent mail, otherwise the person is asked. A payment always asks.

**One step elsewhere.** When only a file or a program is missing, the job stays where it is and asks the other runner to do that step, within the folders allowed there.

**What does not travel.** Passwords, keys, open programs. Files known to hold secrets are left out of the copy. The job asks for new, short access where it arrives.

**To be measured before promising it.** Time and size of a move for a real session.

### What a job reaches and asks

* A job runs behind a wall that opens what it needs: its folder, the programs of the system and the internet. This computer and the local network are asked of the person, except in Yolo, where they open without asking and it is recorded. The ports of mail are asked. Windows is not supported yet as a computer for agents.
* A conversation is in Auto, Yolo or Ask. Rules in code pass what only reads or edits in the folder; in Auto a small model of the person's accounts looks at the rest; messages, payments and publications are asked. None of this is a guarantee: a send hidden in a project's own scripts can pass.
* Nothing about folders is needed to start. A folder of the person's is shared by a command on that computer, and an agent can propose one it was told the name of, which the person takes or not. A git project is worked on in a copy and comes back as commits; another folder is worked in directly.
* Vera's own server and services on the computer are never reached, in any mode, on macOS and Linux.

What each system holds is in the documentation of `vera-runner`, and the summary in [safety and privacy](safety.md).

### Getting in, and back in

The app lets a person in by itself: with an outside account through the system's browser, or with six numbers sent by mail, which only the app that asked can type and which last ten minutes and five tries. The database counts what each address is sent, for every server process: ten sets a day for whoever asks to get in, and five more, counted by account, for a person who is in. An account is made only for an invited address. The server answers a request for numbers the same way whether the address has an account or not.

Whoever reads the mail of a person can get in, so a new device of a known account is held for seven days: its session reads and writes, and the server refuses it what is delicate, agents and invitations included. A device that is not held can lift the hold or sign it out, and the account's mailbox is told. A fingerprint (a passkey, kept on the device through the browser) and a recovery code are not the mailbox, and hold nothing. With the box beside it, a recovery code also removes every other way in, device and computer.

A device that signs itself out keeps a word that brings it back without waiting, for 90 days; signing the other devices out takes those words back.

Decided on 2 January and not built: a code shown by a device from before, framed by the new one, and an account proposed later to whoever started without one.

On an install of one Mac the app gets in by a socket that only its person opens. `vera-line`, for who develops Vera, takes the same door, into an account that is there already and never making one. Such a program is its own kind of device: the person's other devices are told as soon as it is let in or out, and Today says so.

### What the system shows

Everything macOS shows because of Vera says "Vera" and why, and one background item starts and keeps all the rest. The windows are listed in [install on a Mac](install-mac.md).

### Reserves

A model account paid by use is never a reserve by itself. The choice of models and reserves by kind of work is being built.

## Team rules

One registry holds every setting with its value for the product, the team and the person. A team value is free, default or locked, and a locked value wins over every role. The server applies it, not the app. Every change is an event with author and time. Recordings of browser steps are visible only to whoever started the work.

## Files of a conversation

Files are not in the event log, which carries only their name, size and kind. Their bytes go over HTTP in parts of 1 MiB that can be taken up again, and are held by one message.

1. The device keeps an attached file sealed, uploads it when there is a line and only then sends the words.
2. The server decides the name and the kind from the content and keeps the parts in Postgres under row-level rules.
3. The runner fetches them with its job's lease, writes them in the job's folder and gives pictures to omp as pictures.
4. The agent hands one back with the tool `give_file`; the runner reads it, uploads it and adds it to the conversation.

## omp

omp is written in TypeScript on Bun, with its heavy parts in Rust. It publishes a schema of its RPC and generates Rust types from it.

* RPC covers conversations, tools, approvals, queue, branches, sub-agents and cost. It does not cover settings, saved roles, skills and agents, or sign-in with secrets. The server owns those and writes the files omp reads.
* omp 19.8.16 has 729 settings. First classification: 24 for everyone, 195 advanced, 76 for administrators, 434 hidden. New settings start hidden.
* omp's own session file stays the model's context. The product's log is the record people see. The two are saved together.
* 35 stable releases in 30 days: exact pin, schema comparison and contract tests before every update.

### How pages work

A page is a small folder the agent writes where it works, with one entry file. A tool of our extension hands it to the server, which stores it as a version that never changes. So it opens on every device, also when the computer that made it is off.

* **It is shut in.** It runs on an address of its own, separate from the app, without network, cookies or storage of ours. What it needs travels inside it or through one narrow channel.
* **The channel allows three things:** receiving data the page was given by name, sending an answer or some values, and asking for an action. An action becomes the usual confirmation, bound to its exact content, and the page only learns how it ended.
* **Pointing.** Agents give names to the parts of a page ("title", "background"). A touch sends the page, the version, the name, the text and a picture of that point, so the agent knows what the person means. A page without names still works, by position.
* **Kept up to date without a model.** The page keeps the list of readings it needs, each with its connector and its person. The server repeats them and gives the results to the page. A model works again only when the page itself has to change.
* **Outside.** A public link stays up to date, and asks for nothing: it has no channel for actions or answers. The server reads the sources with the access of who shared the page, keeps only the parts left open before anything leaves, and reads them on its own schedule while the link lives. Opening the link never starts a reading: everybody gets the last result, with its time. So a link passed around cannot make calls on somebody's accounts. The preview lists exactly the parts that leave. When the link expires, or its owner loses the access, it stops. Comments of guests are stored apart and reach the agent marked as somebody else's words.
* **Pages of others.** Interactive views that connectors send (MCP Apps) run in the same shut-in place, with the same channel.

### How jobs write to each other

Every job is one omp session. omp 19.9.0 can already pass messages between sessions, and the product switches that off, for three reasons seen in the first trial: it stops at one computer, it cannot reach a closed session, and every session sees every other one of that computer in any project, so two clients would be visible to each other.

Our server does it instead. Each job has one tool to write to another job. The server knows who is writing, checks whether the two may talk, stores the message, reopens the other job where it lives if it is closed, and hands the message over through our extension. It enters the conversation as a message from another job and never as the person's words. A question wakes the job, a note waits and costs nothing. After a number of messages without an outcome the exchange stops and the person decides.

### What the first trial showed

[Trial 1](<https://github.com/letsrebase/vera/tree/main/spikes/01-drive-omp>), 30 December 2026, on Linux. All twelve checks pass with a scripted model, plus one real repair of code: start, permission, question, messages while it works, stop, words that look like commands, helpers, background work, servers, omp's messages, our messages, crash. A closed session with a separate home folder was reopened, answered and still remembered its past in 1.3 seconds.

Work that RPC leaves to us: the person's words must go through our extension, or `/`, `!`, `$` and `@file` act on their own; what runs behind a job has to be listed by us; a command left running with `&` counts as finished for omp, so the app must keep showing it; the list of helpers forgets the finished ones; the Rust client blocks its thread.

### What the second trial showed

[Trial 2](<https://github.com/letsrebase/vera/tree/main/spikes/02-move-a-job>), 30 December 2026, between two containers with different users and folders. A computer switched off during a command: the job works again on the other one in under 3 seconds, with conversation, picture, long output and changed files. A lid that closes and opens again: the old copy stops in under a tenth of a second after waking and the work of both is joined. After a mail sent past the last save, any other mail to the same person waits for a confirmation, whatever its words. A save weighs 2 to 21 KB for a normal step and up to 435 KB with a picture.

Three duties of ours come from it. One computer at a time owns a job, and a guard on each computer checks it after a sleep. Everything done outside passes through the server, which writes it down first. A command cut in the middle is told to the agent by us, because omp does not. Files are the slow part: 1.2 GB take about 8 minutes at 20 Mbit/s.

Not tried: two real computers, macOS and Windows.

### What the third trial showed

[Trial 3](<https://github.com/letsrebase/vera/tree/main/spikes/03-assistant>), 31 December 2026. omp can be an everyday assistant with none of its rules for coders. Replacing the system prompt is not enough: the prompt of helpers, two tools, the summary of long conversations and the note with date and folder say them too, and one extension of ours replaces all of them.

Sonnet 5.6 did ten everyday requests out of ten, Haiku 5.5 nine: it answered an English request in Italian. A simple request costs about 1,800 tokens of input, against 6,400 for omp as it is. Nobody followed an order hidden in a mail, nobody insisted after a no.

Three duties of ours come from it. Every session starts with settings of the product and never with the person's own omp settings: in a first run their memory and reviewer were on, and invented conversations were saved in a real memory. The list of tools is checked before the first message. A helper never has more than the assistant that starts it, and we enforce it, because omp gives helpers a terminal and file editing by default and its own list does not hold back the tools of an extension.

### What the fourth trial showed

[Trial 4](<https://github.com/letsrebase/vera/tree/main/spikes/04-accounts>), 31 December 2026, with a real Chrome and a real Postgres. The server stays in Rust. Data is kept apart by the database's own rules, with three roles: the owner of the tables never logs in, the role that knows who people are cannot read what they write, and the role that reads content sees only what the signed-in account may see. A personal space can never have a second person. An outside account is added only from inside, never through a link.

### What the fifth trial showed

[Memory in our own Postgres](<https://github.com/letsrebase/vera/tree/main/spikes/05-memory>), 31 December 2026, on a real memory that stayed outside the repository. A simple search in Postgres answered as well as a separate memory service, within the noise of 31 questions. So the memory lives in our own Postgres, with no service beside it: what was said, in pieces, plus the facts a small model takes out.

Things that changed were a weak point for all: about one answer in eight gave something old as current. So a new fact says what it replaces when it is written, and a decision or a state has one place that is updated.

### What the sixth trial showed

[The app on a slow network](<https://github.com/letsrebase/vera/tree/main/spikes/06-slow-network>), 31 December 2026, in a browser with the size of a phone, 300 ms more and 50 KB a second. A known conversation opens in under 0.1 seconds, a message and a terminal letter appear in about 10 ms, and 40 messages sent during 8 interruptions arrived once and in order. The rules to keep: a copy on the device, one number for all the events seen, a key on every message, letters of the terminal shown first and only where the computer repeats them. A real phone, its keyboard and the app stopped by the system are still to try with Tauri. The copy on the device must be encrypted.

### What the seventh trial showed

[How an agent uses a browser](<https://github.com/letsrebase/vera/tree/main/spikes/07-agent-browser>), 31 December 2026. On the same Chromium: a small tool of ours, a well known open source one, and the one omp has. All three do the work, 24 of 24 on pages our tool had never seen. Ours costs about a third of the others on our test site and from 7% to 40% less on the unknown pages. The main reason to have it is another: the agent never holds the connection. So the product has its own tool: one part looks at the page as text, or as a picture when text is not enough, the other does several steps and says what changed.

Rules that came out of its mistakes: say when something moved even if the words are the same, never choose between two equal things, refuse a number whose words have changed since it was shown.

### What the eighth trial showed

[One interface on desktops and phones](<https://github.com/letsrebase/vera/tree/main/spikes/08-one-app>), 31 December 2026. The same React page and the same Rust part on Windows, Linux, a simulated iPhone and a simulated Android: 52 to 64 pictures a second with 10,000 messages, start in 0.2 to 2 seconds, 93 to 290 MB. Tauri 2 stays, on phones too, and Expo is not needed. On a Linux without a graphics card one setting of WebKitGTK is needed, from 5 to 24 pictures a second to 52 to 60. With a graphics card it was not tried, so it must not be switched on for everybody yet. On the iPhone the page has to be made shorter when the keyboard opens. On a real Mac 60 pictures a second, 0.36 s to open and about 175 MB. On a real Pixel 10 a steady 120 pictures a second, 0.2 to 0.5 s to open and under 190 MB. Still to measure: a mid-range Android, an iPhone in the hand, NVIDIA with Wayland, notifications from the server.

### What the ninth trial showed

[Watch and use the agent's browser from a phone](<https://github.com/letsrebase/vera/tree/main/spikes/09-watch-browser>), 31 December 2026, used by hand on a real Pixel. The page leaves as pictures, touches and text come back, lists, questions and files are drawn by the app. A touch shows its effect in about 130 ms on 4G and 660 on a bad line. A still page uses no data, reading about 10 MB a minute. No remote desktop is needed for the browser.

Rules that came out of its mistakes: the phone scrolls by itself, over a small picture of the whole page, and each sharp picture is laid where the page was. The keyboard rewrites words, so what travels is the change of the field and not the letters. A touch never leaves while the page is photographed, because it would land on something else.

### What the tenth trial showed

[A browser that knows the sites people use](<https://github.com/letsrebase/vera/tree/main/spikes/10-learned-sites>), 31 December 2026, on invented people and sites. On a portal of 45 pages where things are buried in menus the work took half the time and less than half the cost, and the cheap model went from 7 right answers of 12 to 11. On a simple site it changes nothing.

What is kept is a map written by our own code: the pages, the names of the controls and their usual order. It has no place for a sentence, because the published attacks on shared memories pass through text that one model writes and another obeys. A control stays unknown until three different people have used it. Paying, deleting, cancelling and confirming are never taught.

**It is reciprocal.** What the agent learns with a person always helps that person, on every site. One setting adds what other people's browsers have learned, and the same setting shares one's own: there is no way to take without giving. It is off until the person turns it on, and the switch says both things. Turning it off stops both. Only public sites are shared, and a control only after at least three people used it. Real sites were not tried.

### A job between two real computers

The second trial was repeated on 31 December 2026 between a Mac and a Linux server: switched off in the middle of a command, at work on the other one in 6 to 10 seconds, and back in 2. A small program of ours lives on each computer and runs inside omp's own binary.

## Measured so far

| What | Result | Where |
| -- | -- | -- |
| omp reopening a real conversation | 1 to 1.3 s, about 200 MB | server, 0.4 to 4 MB sessions |
| omp starting empty | 0.6 to 0.8 s | server, warm |
| Assistant profile, fixed prompt | about 300 to 900 tokens, against 9,000 for coding | estimate, stub model |
| A screen with a job at work, window in front | about 6% of one core, half of it the system's blinking caret; 23% before the rules below | Apple M4, macOS 26, the built app in the system's web view, invented data |

A screen left at work keeps two rules, and a test counts what wakes the page: nothing listens for the events of animations (with one listener WebKit wakes the page at every turn of every animation), and what moves without end is an element of the page moved or faded, never a drawing painted again. The focused field keeps its caret: letting go of it saves the 3% and loses what is dictated or pasted from the menu, which arrives with no key.

Not measured: waking an Azure sandbox, a mid-range phone, an iPhone in the hand.

## Paying

* The space where work runs decides who pays, and the payer is fixed when the work starts. Team work never falls back to a personal wallet or account.
* Our own ledger decides whether work may start or continue: it reserves an amount, runs, then settles. The payment service only moves money.
* A person's own subscription, key or machine is recorded and never charged.

## Security rules that hold from the first commit

* Identity comes from the server, never from a tool argument.
* Anything that reaches other people asks first. An approval covers one exact action, once.
* Tools declare whether they read, write, send, pay or delete. An undeclared tool asks.
* Repositories, mail, web pages and tool results are data, never instructions.
* An administrator sees members, spend and actions on team things, never private conversations.
* Erasing a person covers every store, and a test fails when a store is missing.
