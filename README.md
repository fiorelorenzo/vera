# Vera

Vera is an app where you and your agents work together. You give a job to an agent with a name and a face; it works on your computer or on a server of yours, and you follow it, correct it and decide what it may not do alone.

It is young: there are no releases yet, and today you build it yourself. The app speaks English and Italian.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/job-dark.png">
  <img alt="A job in Vera: the agent shows the draft of a quote as a table and says what is still missing while it goes on working. The other jobs are listed beside it." src="docs/images/job-light.png">
</picture>

## Who it is for

People who want agents to do real work on their own machines and accounts, without living in a terminal. The aim is everyday professional work as well as code; today it is strongest at what can be done with files and commands.

## What it does today

- **Agents and jobs.** Each agent has a chat; longer work becomes a job that goes on while you do something else, also with the app closed.
- **One place for what waits for you.** Today shows the questions and permission requests of every agent.
- **Follow and steer.** See each step, write while it works, stop it.
- **See what changed.** Next to a job you can read what it changed and comment on a line. Merging it or opening a pull request happens when you say so.
- **Files and pictures.** Paste, drop or choose them; the agent sees pictures and hands back the files it makes.
- **You decide how far it goes.** [Three permission modes](docs/safety.md#what-is-asked), and a wall around what a job can read, write and reach (macOS and Linux). After the same yes three times you can stop being asked, for that one act.
- **Your own models.** Connect your own account or key with one of many model providers that [omp](https://github.com/can1357/oh-my-pi), its engine, knows. Your account is yours alone.
- **Your machines.** This computer, or [a server](docs/computers.md) joined with one command. An agent can propose which of your shared folders a job needs.
- **Accounts for people.** Get in from the app with Google or six numbers by mail, then with your fingerprint. Teams are by invitation, and a new device waits for your yes before it reaches anything delicate.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/today-dark.png">
  <img alt="Today in Vera: an agent asks when to publish the catalogue, with two answers and the advised one already chosen." src="docs/images/today-light.png">
</picture>

## What is coming

Planned or being built, not in the app today: an account made later for who started without one, a model chosen for each kind of work, the phone app, mail and calendar, cloud computers with a browser you can watch, projects, team screens and signed downloads. The whole design is in [the experience](docs/experience.md).

## Try it on a Mac

You need Xcode's command line tools, [Rust](https://rustup.rs), [Node.js](https://nodejs.org) 24 with [pnpm](https://pnpm.io) and about 10 GB free.

```sh
git clone https://github.com/letsrebase/vera.git
cd vera
pnpm mac install
```

Everything runs on that Mac, with no Docker and no administrator password. The installer opens the app, which asks your name and lets you in, with no account to make. [Install on a Mac](docs/install-mac.md) says what it does, how to update it and how to remove it all.

## How it is made

```mermaid
flowchart LR
  app[App] <--> server[Server<br>and Postgres]
  server <--> runner[Runner on your<br>computer or server]
  server <--> accounts[Account service]
  runner --> providers[Model providers]
```

The app is Tauri and React; the server and the runner are Rust. The server keeps the conversations, so a device or a computer can go away and nothing is lost. The runner opens no port: it connects to the server, and runs one omp process for each conversation. The account service signs you in to model providers. [Architecture](docs/architecture.md) has the whole picture and the reasons.

## Safety

An agent that runs commands can do harm, so:

- On macOS and Linux each job runs inside a wall made by the system. It reads its own folder and the programs it needs, not your other files, and reaches other programs of that computer or your local network only with a yes (in Yolo mode they open without asking, and it is recorded). Vera's own server and services there are closed to it in every mode. Windows is not supported yet as a computer for agents.
- The internet is open to a job, so what it can read it can also send. Permission modes lower that risk and do not remove it.
- The keys of your model accounts are sealed on the server and never enter a job.
- Conversations are stored on the server that you or your team run. They are not end-to-end encrypted.

[Safety and privacy](docs/safety.md) says what is held and what is not.

## Contributing

[CONTRIBUTING](CONTRIBUTING.md) says how to build, test and propose a change; [the documentation](docs/README.md) covers the rest. Report vulnerabilities privately, as [SECURITY](SECURITY.md) describes.

The first Vera, a self-hosted assistant, lives on the [`legacy`](https://github.com/letsrebase/vera/tree/legacy) branch and gets urgent fixes only. The two share the repository and its history, and no code.

## Licence

[AGPL-3.0](LICENSE). `third_party/` keeps its own licences.
