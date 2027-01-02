# Install on a Mac

Everything for one person on one Mac: the database, the server, the account service, the runner of the computer and the app, on this machine only, with no Docker and no administrator password.

## What you need

- Xcode's command line tools: `xcode-select --install`
- [Rust](https://rustup.rs)
- [Node.js](https://nodejs.org) 24 with [pnpm](https://pnpm.io)
- About 10 GB free for the first build

## Install

```sh
git clone https://github.com/letsrebase/vera.git
cd vera
pnpm mac install
```

It builds everything, installs it and opens the app. Add `--sign auto` to sign it with your own Developer ID.

## The first sign-in

The app asks your name, filled in as your Mac knows it: press the button and you are in. There is no account to make, no browser and no code, and the same press connects this computer. Then connect your Claude or ChatGPT plan in Models and accounts, and make your first agent. Signed out, or after reinstalling over your data, one button with your name lets you back in.

Without an account Vera lives on this Mac only: no phone, no team, and no copy if the Mac breaks. An account is made inside the app, with Google or a code by mail, on a server that has them; this install has neither, and making one later while keeping what is on the Mac is decided and not built.

The app is let in through a socket in a folder of the data that only you open (`owner/sock`). No web page, no other user of the Mac, nothing on the network and no job behind the wall reaches it, and a server that others reach never has one. If something keeps it shut, the server runs all the same, and `pnpm mac status` says so.

## Commands

The installer also finds Node, `pnpm`, `cargo` and the command line tools in the usual places when the shell has no profile, as over SSH. With `--yes` it asks nothing, so somebody else, an agent too, can run it for you over SSH while you are signed in at the screen; `--email you@example.com` keeps your address on your person, for the account you may make later. Run again, it finishes an install that stopped half way.

|Command|What it does|
|---|---|
|`pnpm mac update`|Builds the sources as they are now (after a `git pull`), copies the data, and goes back to the version before if the new one does not start|
|`pnpm mac status`|What runs, the free disk, the last copy, and a copy that failed|
|`pnpm mac logs`|Gathers the logs in one file, without words, keys or addresses of people|
|`pnpm mac backup`, `pnpm mac restore <copy>`|The database is copied every day and the last seven are kept; these make one now and put one back|
|`pnpm mac remove`|Takes it all away, the background item, keychain items and folders; asks whether to keep the conversations|

## Where things are

The programs are in `~/Applications/Vera` and the data in `~/Library/Application Support/Vera`; `~/Applications/Vera/vera` runs the same commands without the sources. The agents work in `~/Vera`, which is yours and is never removed.

## Signing

The app is built on your Mac and not downloaded, so macOS opens it without the warning for unsigned apps. It is signed ad hoc unless you give `--sign`, with the hash of a "Developer ID Application" certificate of your keychain or `auto` for the one that ends last: then every program of it is signed inside out, with the hardened runtime and a secure timestamp, `update` signs the same way, and what you allowed stays allowed. The signature runs in the session of your screen, where the keychain opens, also when the install is run over SSH. Nothing is registered with Apple and nothing is notarized. The copies of the database are on the same disk: Time Machine keeps them elsewhere too.

## For development

[`vera-line`](../crates/line/README.md), a device on the command line for who develops Vera, gets into an install with `vera-line sign-in --install`: by the same door as the app, into your account, listed among your devices as a program. Today says at once that it got in, with one act to send it away.

## In the background

One background item of Vera, "Vera", does all that runs in the background: a launchd agent of yours whose program is the app's own. It starts the database, the server, the account service, the computer's runner and the app, starts again what stops, copies the database every day and keeps the logs short; a copy that failed or a disk nearly full is said on Oggi in the app. If the app stays without an answer, its screen has "Restart Vera", which starts this item again.

## What macOS asks

Every window of macOS that Vera can cause says "Vera":

|When|What macOS says|Why|
|---|---|---|
|At the first install, once|"Vera" can run in the background; in System Settings, General, Login Items & Extensions, one item "Vera", with the developer's name when signed|It keeps the server and your agents running|
|The first time a job reads Documents, Desktop or Downloads, or an external or network disk, of a folder you shared|"Vera" would like to access files there, and that an agent of yours needs one for a job you gave it|macOS guards those folders; it holds Vera, not the program of the job, responsible|
|The first time a job reaches another device of your network|"Vera" would like to find devices on your local network, for a job you gave an agent|macOS guards the local network|
|Without `--sign` only, after an update|"Vera" wants to use your information in "Vera" in your keychain: choose Always Allow|The app keeps your session and the key of its copy there, and macOS does not know an ad hoc build is the same app|
|Never|Incoming connections, notifications, automation of other apps, camera, microphone, contacts, calendar, location|Everything listens on this machine only, and Vera asks for none of these|

A computer [joined with a code](computers.md) has the same one item, "Vera": its runner, under that name.

## Keep the data folder private

**A copy of the data folder opens everything.** The daily copies, the database, `secrets/secrets.json` and `secrets/master.keys` are all under `~/Library/Application Support/Vera`: whoever has one copy of that folder, a Time Machine one too, has the keys with what they lock, so keep it as you would keep the keys. A copy of the database alone does not open the secrets in it: to restore it on another Mac, `master.keys` is needed too. The server answers on `http://localhost`, where passkeys work without a domain; the passkey is saved for `localhost`.
