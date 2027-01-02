# Run a server

There are no releases yet, so a server is built from the sources. For a server on your own machine, to develop on, see [development](development.md). For one person on one Mac, [the installer](install-mac.md) does all of this.

## What a server takes

Build it, give it a Postgres and its variables in the environment, prepare the database and start it:

```sh
cargo build --release -p vera-server
target/release/vera-server migrate
target/release/vera-server serve
```

It listens on `127.0.0.1:8740`, or on `VERA_LISTEN`, for a proxy in front of it that ends TLS.

|Variable|What it is|
|---|---|
|`VERA_DATABASE`|The address of the Postgres database, without a user: `postgres://host:5432/vera`|
|`VERA_ADMIN_DATABASE`|For `migrate` only: the same database with a user that may create roles|
|`VERA_GATE_PASSWORD`, `VERA_APP_PASSWORD`, `VERA_KEYS_PASSWORD`|Passwords of the three database roles `migrate` makes. Long random values|
|`VERA_URL`|`https://` and the host people type, with no path. Passkeys belong to that host: changing it loses them|
|`VERA_BEHIND_PROXY`|`true` behind a proxy that writes the client's address in `X-Forwarded-For`, `false` without one. The server does not start without it: behind a proxy, `false` would count every person as one for the limits|
|`VERA_SMTP`, `VERA_MAIL_FROM`|The mail server, as `smtps://user:password@host` or `smtp://user:password@host:587?tls=required`, and the sender. The server does not start without them: invitations and the notices of a changed account are mails|
|`VERA_OIDC_ISSUER`, `VERA_OIDC_CLIENT_ID`, `VERA_OIDC_CLIENT_SECRET`, `VERA_OIDC_NAME`|An OpenID Connect provider to sign in with, if any. For Google the issuer is `https://accounts.google.com`, the name is `Google`, and the redirect address to register is `<VERA_URL>/outside/back`|
|`VERA_RUNNER_VERSION`, `VERA_RUNNER_DOWNLOADS`|The version of the runner the computers are to have and the address of its releases, if any. See [updates of the runner](computers.md#updates-of-the-runner)|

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

## Ways of signing in

Adding or removing a way of signing in asks first for a passkey of that account. An account with no passkey, made with an outside account, is asked for that instead: it is the one proof there is and not as good, since a provider says no more than that the browser has a session with it. The mail about such a change says that nothing else was needed. Nobody who has lost their only passkey can change how they sign in yet.

Once the domain is chosen the app gets back from the browser through App Links and Universal Links on it (`/.well-known/assetlinks.json` and `apple-app-site-association`, and the domain in the app's configuration), because any app on a phone can claim the scheme alone. Either way the app takes a returned code only while it has asked for one.
