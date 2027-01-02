# Vera

An app where people and their agents work together: every job is a coding or assistant session that runs on your computer, on a server or in the cloud, and can be followed from anywhere.

It is being built, and there are no releases yet. To use it for real work, [install it on your own Mac](#on-one-mac).

## On one Mac

Everything for one person on one Mac: the database, the server, the account service, the runner of the computer and the app, on this machine only, with no Docker and no administrator password. It needs Xcode's command line tools (`xcode-select --install`), [Rust](https://rustup.rs), [Node.js](https://nodejs.org) 24 with [pnpm](https://pnpm.io), and about 10 GB free for the first build.

```sh
pnpm mac install            # --sign auto signs it with your own Developer ID
```

It builds everything, installs it and opens the app, which asks your name, filled in, and one button. There is no account to make, no browser and no code: the same press connects this computer. Then connect your Claude or ChatGPT plan in Models and accounts, and make your first agent. Signed out on that Mac, one button with your name lets you back in.

Without an account Vera lives on this Mac only: no phone or other computers, nobody to invite, and what is on the Mac is lost with it. The app lets you in through a socket in a folder of the data that only you open (`owner/sock`): no web page, no other user, nothing on the network and no job behind the wall reaches it, and a server that others reach never has one (`crates/server/src/accounts/owner.rs`).

It needs Node 24, `pnpm`, `cargo` and the command line tools of Xcode, which it also looks for in the usual places when the shell has no profile, as over SSH. With `--yes` it asks nothing, so somebody else, an agent too, can run it for you over SSH while you are signed in at the screen; `--email you@example.com` keeps your address on your person, for the account you may make later. Run again, it finishes an install that stopped half way.

|Command|What it does|
|---|---|
|`pnpm mac update`|Builds the sources as they are now (after a `git pull`), copies the data, and goes back to the version before if the new one does not start|
|`pnpm mac status`|What runs, the free disk, the last copy, and a copy that failed|
|`pnpm mac logs`|Gathers the logs in one file, without words, keys or addresses of people|
|`pnpm mac backup`, `pnpm mac restore <copy>`|The database is copied every day and the last seven are kept; these make one now and put one back|
|`pnpm mac remove`|Takes it all away, the background item, keychain items and folders; asks whether to keep the conversations|

The programs are in `~/Applications/Vera` and the data in `~/Library/Application Support/Vera`; `~/Applications/Vera/vera` runs the same commands without the sources. The agents work in `~/Vera`, which is yours and is never removed.

The app is built on your Mac and not downloaded, so macOS opens it without the warning for unsigned apps. It is signed ad hoc unless you give `--sign`, with the hash of a "Developer ID Application" certificate of your keychain or `auto` for the one that ends last: then every program of it is signed inside out, with the hardened runtime and a secure timestamp, `update` signs the same way, and what you allowed stays allowed. The signature runs in the session of your screen, where the keychain opens, also when the install is run over SSH. Nothing is registered with Apple and nothing is notarized. The copies of the database are on the same disk: Time Machine keeps them elsewhere too.

For who develops Vera, `--development-sign-in` at `install` or `update` lets [`vera-line`](crates/line/README.md) be signed in with one touch: any program of the Mac can then ask for a sign-in, which the page says before it is given. `status` says when it is on, updates keep it, and `--no-development-sign-in` takes it back.

One background item of Vera, "Vera", does all that runs in the background: a launchd agent of yours whose program is the app's own. It starts the database, the server, the account service, the computer's runner and the app, starts again what stops, copies the database every day and keeps the logs short; a copy that failed or a disk nearly full is said on Oggi in the app.

Every window of macOS that Vera can cause says "Vera":

|When|What macOS says|Why|
|---|---|---|
|At the first install, once|"Vera" can run in the background; in System Settings, General, Login Items & Extensions, one item "Vera", with the developer's name when signed|It keeps the server and your agents running|
|The first time a job reads Documents, Desktop or Downloads, or an external or network disk, of a folder you shared|"Vera" would like to access files there, and that an agent of yours needs one for a job you gave it|macOS guards those folders; it holds Vera, not the program of the job, responsible|
|The first time a job reaches another device of your network|"Vera" would like to find devices on your local network, for a job you gave an agent|macOS guards the local network|
|Without `--sign` only, after an update|"Vera" wants to use your information in "Vera" in your keychain: choose Always Allow|The app keeps your session and the key of its copy there, and macOS does not know an ad hoc build is the same app|
|Never|Incoming connections, notifications, automation of other apps, camera, microphone, contacts, calendar, location|Everything listens on this machine only, and Vera asks for none of these|

A computer joined with a code (below) has the same one item, "Vera": its runner, under that name.

**A copy of the data folder opens everything.** The daily copies, the database, `secrets/secrets.json` and `secrets/master.keys` are all under `~/Library/Application Support/Vera`: whoever has one copy of that folder, a Time Machine one too, has the keys with what they lock, so keep it as you would keep the keys. A copy of the database alone does not open the secrets in it: to restore it on another Mac, `master.keys` is needed too. The server answers on `http://localhost`, where passkeys work without a domain; the passkey is saved for `localhost`.

## Build it

You need [Rust](https://rustup.rs), [Node.js](https://nodejs.org) 24 or later with [pnpm](https://pnpm.io), and [what Tauri asks of your system](https://tauri.app/start/prerequisites/). Then:

```sh
pnpm build
```

It installs what is missing and builds everything: the interface, the app, the server and the runner. `pnpm check` and `pnpm test` are what a pull request must pass; the tests start a Postgres in Docker and drive the gallery and the server's pages in the Chrome you have installed. `pnpm dev` opens the app.

The app signs in to the server its build names in `VERA_SERVER` (`https://…`, or `http://` to this machine); a development build also takes it from its environment. Signing in happens in the system's browser, which comes back through the app's `com.letsrebase.vera://` link; on macOS that needs the bundled app (`pnpm --filter @vera/app tauri build --debug --bundles app`). A development build can be given a program to run instead of the browser in `VERA_BROWSER`, and a session in `VERA_TOKEN` (from `dev-session` below) instead of signing in.

To run a server on your machine, give a Postgres, its passwords and the address of the server in the environment. A developer needs no passkey and no mail server: `dev-session` opens an account on the server's machine.

```sh
export VERA_GATE_PASSWORD=... VERA_APP_PASSWORD=... VERA_KEYS_PASSWORD=... VERA_DATABASE=postgres://127.0.0.1:5432/vera
export VERA_URL=http://localhost:8740
VERA_ADMIN_DATABASE=postgres://postgres:...@127.0.0.1:5432/vera cargo run -p vera-server -- migrate
cargo run -p vera-server -- serve
cargo run -p vera-server -- dev-session --name "Luca Ferri" --email luca@example.com
```

The last one prints a token, and is refused when `VERA_URL` names anything but this machine. A device connects to `ws://127.0.0.1:8740/live` with `Authorization: Bearer <token>`.

A computer runs a person's agent for them. Until the app can make agents, the server's machine does:

```sh
cargo run -p vera-server -- dev-agent --email luca@example.com --name Elia
```

## Add a computer or a server

One command, on the computer itself. It opens no port: the runner connects to the server. Until there are releases, build the program first with `cargo build --release -p vera-runner` and copy `target/release/vera-runner` where you like.

```sh
vera-runner join https://vera.example.com
```

It downloads the one omp the product runs into a folder of its own, shows a code, and waits for its person to type it in Vera on a device where they are signed in. Then it installs itself as a service of that user, not of the system: a launchd agent on macOS, a `systemd --user` unit on Linux (it asks to stay when you are signed out, and says how an administrator grants it when the system refuses). Where there is no systemd it refuses; `--no-service` connects without one, and `vera-runner work` runs it. Windows is not supported yet. On Linux commands are isolated with `bubblewrap`; where it is missing, or Ubuntu's AppArmor stops it, the runner says so and what to do, and asks before each command.

Until the app has the screen that takes the code, a signed-in session says yes through the server:

```sh
curl -s https://vera.example.com/api/join/look -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"code":"ABCD-2345"}'
curl -s https://vera.example.com/api/join/approve -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"request":"<from the first answer>"}'
```

Agents work in a new folder, `~/Vera`, and in no other of your files. `vera-runner folders work <folder>` moves where they work, `folders add <folder>` lets them read one more, `folders remove <folder>` takes one back at once: work that used it is cut and goes on without it. No folder of the system, of programs or of their settings is given (the dot folders of your home, `Library`, `bin` and `Applications` among them; the cloud drives under `Library` and the disks under `/run/media` are given), nor one holding something your computer starts by itself. A folder agents read must hold no socket or pipe, and so must the one they work in unless it is a git repository, which they work on through a copy. Joining another server starts again from `~/Vera`. `status`, `stop`, `start` and `install` look after the service (what it says is in `journalctl --user -u vera-runner` on Linux, and in `log/runner.log` of its data folder on macOS); `remove` takes away the service, the runner's data, its token and its record on the server, and leaves your folders. A computer removed in Vera stops by itself. Until the account service gives models, `join --model <provider/model>` and `--models <models.yml>` name them.

### Updates of the runner

A server says which runner it wants with `VERA_RUNNER_VERSION` and `VERA_RUNNER_DOWNLOADS`. A runner moves only to a newer version, at a moment when no agent is working, after trying it: one that does not reach the server within a minute is left and the old one goes on. The one before is kept until the new one has run for an hour with work done, and comes back if the new one crashes three times before it has stayed connected a few minutes. A folder or a models file that is not there is waited for, not a crash. The releases are at `<VERA_RUNNER_DOWNLOADS>/app-v<version>/`, each `vera-runner-<linux|darwin>-<x64|arm64>` with a `.minisig` of [minisign](https://jedisct1.github.io/minisign/) beside it whose trusted comment is `app-v<version> <file name>`:

```sh
minisign -S -H -s runner.key -m vera-runner-linux-x64 -t "app-v0.2.0 vera-runner-linux-x64"
```

A released runner is built with `VERA_RUNNER_VERSION` and with the public key in `VERA_RUNNER_PUBLIC_KEY`, and does not build with the key alone; one built without a key never updates itself. The address of the releases carries no query, and is on the server's own machine only when the server is.

A server that people reach takes, beside those:

|Variable|What it is|
|---|---|
|`VERA_URL`|`https://` and the host people type, with no path. Passkeys belong to that host: changing it loses them|
|`VERA_BEHIND_PROXY`|`true` behind a proxy that writes the client's address in `X-Forwarded-For`, `false` without one. The server does not start without it: behind a proxy, `false` would count every person as one for the limits|
|`VERA_SMTP`, `VERA_MAIL_FROM`|The mail server, as `smtps://user:password@host` or `smtp://user:password@host:587?tls=required`, and the sender. The server does not start without them: invitations and the notices of a changed account are mails|
|`VERA_OIDC_ISSUER`, `VERA_OIDC_CLIENT_ID`, `VERA_OIDC_CLIENT_SECRET`, `VERA_OIDC_NAME`|An OpenID Connect provider to sign in with, if any. For Google the issuer is `https://accounts.google.com`, the name is `Google`, and the redirect address to register is `<VERA_URL>/outside/back`|
|`VERA_RUNNER_VERSION`, `VERA_RUNNER_DOWNLOADS`|The version of the runner the computers are to have and the address of its releases, if any. See [updates of the runner](#updates-of-the-runner)|

The first person is invited from the server's machine with `vera-server invite --email …`, which mails them the link. The others are invited by who runs their team.

People connect the model plans and keys they own through the account service (`services/accounts`), which runs beside the server on the same machine and keeps nothing: the server seals what it gives back. The server uses it once it is told where it is:

|Variable|What it is|
|---|---|
|`VERA_ACCOUNTS_URL`|`http://127.0.0.1:8741`: the service listens on this machine only|
|`VERA_ACCOUNTS_SECRET`|32 characters or more, the same for both: only the server may speak to the service|
|`VERA_MASTER_KEYS`|A file of master keys, one of `openssl rand -base64 32` on each line, the one that seals first. What it sealed opens with nothing else|
|`VERA_PROVIDERS_OFF`|Optional, a file with one provider or way of signing in on each line. A line stops its use at once, with no restart|
|`VERA_MODEL_TOKEN_SECONDS`|Optional, how long the token of a computer's job lasts unless the server keeps it going: an hour|

A computer gets that token with each conversation that has something to be said, for the accounts of the person it belongs to. It is held in memory only and taken back when the conversation is idle or moves, or the computer is removed; whatever else takes it, the computer gets another at the next look. An account that ends, reaches its limit or is removed in the middle is said in the conversation. In a team's conversation the author's own plan serves their words only after they say yes, once for each team (`POST /api/spaces/{space}/plan`, taken back with `DELETE`, and gone with the membership).

The account service runs each sign-in, and the calls of each connected account, in a process of their own, since omp's library is made for one person with one account. An account's process takes about 75 MB while it is used and is kept five idle minutes. There are at most 32 at once (`VERA_ACCOUNTS_PROCESSES`, read by the service), four of them at most for one person: past that the longest idle one ends, and with none idle a request waits. Every connection of these processes leaves through the service, which resolves the name and refuses private and local addresses, so the machine needs a direct way out to the providers: a proxy set in the environment is not used. A custom or Enterprise address of a provider cannot be connected yet.

To try it with your own accounts on a developer's server as above:

```sh
export VERA_ACCOUNTS_SECRET="$(openssl rand -base64 32)"
pnpm --filter @vera/accounts start &          # port 8741, or VERA_ACCOUNTS_PORT
openssl rand -base64 32 > master.keys          # keep it outside the repository
export VERA_ACCOUNTS_URL=http://127.0.0.1:8741 VERA_MASTER_KEYS=$PWD/master.keys
cargo run -p vera-server -- serve &
export VERA_SERVER=http://127.0.0.1:8740
export VERA_TOKEN="$(cargo run -p vera-server -- dev-session --name "Luca Ferri" --email luca@example.com)"
pnpm dev                                       # the app
```

Connect them in the app, in Settings, Models and accounts. The device listens where Claude and ChatGPT send the browser back; where it cannot hear, copy the whole `localhost` address the browser ends on and paste it in the app.

Adding or removing a way of signing in asks first for a passkey of that account. An account with no passkey, made with an outside account, is asked for that instead: it is the one proof there is and not as good, since a provider says no more than that the browser has a session with it. The mail about such a change says that nothing else was needed. Nobody who has lost their only passkey can change how they sign in yet.

Once the domain is chosen the app gets back from the browser through App Links and Universal Links on it (`/.well-known/assetlinks.json` and `apple-app-site-association`, and the domain in the app's configuration), because any app on a phone can claim the scheme alone. Either way the app takes a returned code only while it has asked for one.

|Folder|What it is|
|---|---|
|`crates/protocol`|What the app, the server and the runner say to each other. The types of the interface are made from it|
|`crates/domain`|The rules of the product, with no network, no database and no clock|
|`crates/database`|Postgres: tables, roles, and the one way in|
|`crates/vault`|Sealed values: a key for each space and person, wrapped by a master key, and the tokens of runners|
|`services/accounts`|The account service: what only omp's library knows of model providers, sign-in, renewal and each one's language|
|`crates/server`|The server|
|`crates/omp`|Drives omp, the engine of every agent|
|`crates/settings`|omp's settings as the product offers them: who sees each, what wins, and the file omp reads|
|`crates/runner`|Runs a person's agents on one computer|
|`crates/device`|What the app keeps on the desktop and the phone: the encrypted copy of the conversations, the connection and what waits to leave|
|[`crates/line`](crates/line/README.md)|`vera-line`, a device on the command line for development: not given to people|
|`packages/client`|The door between the interface and the Rust core|
|`packages/ui`|Tokens, shared components, and the words and formats of the two languages|
|`packages/conversation`|A conversation on the screen|
|`apps/app`|The app, one for desktop and phone|
|`apps/gallery`|Every component in every state: `pnpm --filter @vera/gallery dev`|

What the product does and how it is made: [the experience](docs/experience.md) and [the architecture](docs/architecture.md).

## The trials

The risky parts were tried one at a time before starting, in `spikes/`. A trial is never imported by the product.

|Trial|Question|Answer|
|---|---|---|
|[`spikes/01-drive-omp`](spikes/01-drive-omp/README.md)|Can our program drive [omp](https://github.com/can1357/oh-my-pi) through everything a job needs, and can jobs talk to each other?|Yes, with a small extension of ours in every session|
|[`spikes/02-move-a-job`](spikes/02-move-a-job/README.md)|Can a job change computer while it works, with nothing lost and nothing done twice?|Yes, also between a Mac and a Linux server|
|[`spikes/03-assistant`](spikes/03-assistant/README.md)|Can omp be an everyday assistant, with none of its rules for coders left?|Yes, with one extension and settings of our own. Sonnet did ten requests out of ten|
|[`spikes/04-accounts`](spikes/04-accounts/README.md)|Is it cheap enough to write accounts, passkeys, invites and devices in Rust?|Yes. The server stays in Rust|
|[`spikes/05-memory`](spikes/05-memory/README.md)|Is our own Postgres enough for the memory, without a separate service?|Yes. It answered as well as Hindsight on a real memory. Things that change need a design of their own|
|[`spikes/06-slow-network`](spikes/06-slow-network/README.md)|Can the app feel immediate on a phone with a slow network that comes and goes?|Yes, in a browser of the size of a phone. A real phone is still to try|
|[`spikes/07-agent-browser`](spikes/07-agent-browser/README.md)|Which tool should an agent use to drive our browser?|A small one of ours: same work, never more expensive, and the agent never holds the connection|
|[`spikes/08-one-app`](spikes/08-one-app/README.md)|Can one interface run on desktops and phones with Tauri?|Yes, on Windows, macOS, Linux and phones: 120 pictures a second on a real Pixel. A cheap phone is still to measure|
|[`spikes/09-watch-browser`](spikes/09-watch-browser/README.md)|Can a person watch and use the agent's browser from a phone?|Yes, without a remote desktop. A touch shows its effect in 0.13 seconds on 4G, and the page scrolls as the phone's own|
|[`spikes/10-learned-sites`](spikes/10-learned-sites/README.md)|Can the agent learn the sites people use, and share it safely?|Yes, where things are hard to find: half the time, and a cheap model goes from 7 to 11 right of 12. A simple site gains nothing|
|[`spikes/11-provider-accounts`](spikes/11-provider-accounts/README.md)|Can a service of ours sign a person in to every provider omp supports, seal the credentials and give runners a token that can be taken back?|Yes, with a service of our own on omp's library: its broker and gateway cannot keep two people apart. Every kind of sign-in against stand-ins, Claude and ChatGPT with real plans|
|[`spikes/12-sealed-access`](spikes/12-sealed-access/README.md)|Can a person stay signed in with a small sealed packet for each site instead of a whole browser profile?|Yes, on invented sites and on four real ones, two of them heavy. Only a key that cannot leave the browser needs a folder. How long the real ones stay signed in is being measured|

The first Vera, a self-hosted assistant, lives on the [`legacy`](https://github.com/letsrebase/vera/tree/legacy) branch and gets urgent fixes only. The two share the repository and its history, and no code.

Licensed under [AGPL-3.0](LICENSE). `third_party/` keeps its own licenses.
