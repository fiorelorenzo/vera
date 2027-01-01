# Sign in to every provider of omp

The product has this in [`services/accounts`](../../services/accounts) (the sign-ins, renewal and model calls, with these stand-ins in its tests) and [`crates/server/src/models`](../../crates/server/src/models) (the accounts, sealed, and the runners' tokens). What follows is the trial as it was.

**Question.** Can a small service of ours, on omp's own `pi-ai` library at the version the product pins, sign a person in to every kind of provider omp supports, from an app on a desktop or on a phone, keep the credentials sealed for that person, and give a runner only a token that is limited and can be revoked?

**Answer.** Yes. Against stand-in providers every kind of sign-in omp has goes through, and a real omp answers through the service holding nothing but our token. It takes our own small service, because omp's `auth-broker` and `auth-gateway` cannot keep two people apart. A person signed in to Claude and ChatGPT with their real plans, from a phone: both answered and renewed from the service. The other providers were tried only against stand-ins.

Run on 31 December 2026 with `pi-ai` 19.9.1 and Bun 1.4.4: on Linux with omp 19.9.1 as the runner, on macOS with omp 19.2.1. All 40 checks passed on both.

## The list

[`providers.md`](providers.md) is made by code from omp: its rules, and what each sign-in shows and asks when run. 122 providers, 105 connectable:

|Sign-in|Providers|What the person does|
|---|---|---|
|API key, some with questions (region, account id)|80|Pastes a key. 5 of them have no sign-in in omp and the service takes the key itself|
|Return to `localhost`|11|Signs in on the provider's page; the app catches the return, or the person pastes the address|
|Device code|8|Types a code on the provider's page|
|Approval on the provider's page|2|Confirms; nothing to type|
|Return to another program's link (`zcode://`, `vscode://`)|2|Pastes the address, if the browser shows it|
|Code by email|1|Types the code|
|Code copied from the page, through a program omp runs|1|Pastes the code|

The 17 not connectable each have a written reason: cloud credentials of a machine (Bedrock, Vertex), a model server the person runs (Ollama, LM Studio, vLLM, llama.cpp, LiteLLM, Bifrost), something on the machine itself, a file of another program (`devin-cli`), an environment variable read where the model is called (CoreWeave), no address for a key to go to (Azure), and two that omp itself switched off.

## The localhost return, with the service elsewhere

The provider sends the person's browser to `localhost`, which is the person's device and not the service. omp's own sign-in listens where it runs, so the service starts omp's flow without a listener and hands it the address the device got. Two ways for the device to get it:

- **The app listens** on the port named in the sign-in address ([`catch.ts`](catch.ts)). Works on a desktop.
- **The person pastes** the address from the browser's address bar, after the page fails to load. Works everywhere omp accepts it, which is every provider of this kind.

Not listening on the service is also what lets two people sign in at once: ChatGPT's port cannot move, and with omp's own listener the third person on one server is refused.

On a phone, tried with a small app and no more than a listener, on an Android 16 emulator with Chrome 155 ([`phone/run.sh`](phone/run.sh)):

|Time the person took on the page, the browser in front|The app|
|---|---|
|3 s|Caught the return|
|90 s|Nothing: Android had frozen the app, and the browser waited. The return was caught as soon as the person went back to the app|

So the app can listen, and cannot count on hearing at once: the person may have to go back to it, and the screen must say so. A service in the foreground keeps an app from being frozen; that was not tried. Pasting stays as the way that always works.

An iPhone was not tried. By Apple's rules an app in the background is suspended, and the system's sign-in window catches only links of the app's own scheme, not `localhost`: paste, or a device code, is what to expect there.

No provider of the localhost kind fails for the service being elsewhere, as far as omp's code goes: all accept a pasted address. Whether each real provider accepts the sign-in is for real accounts.

## The service

|File|What it is|
|---|---|
|[`signin.ts`](signin.ts)|One sign-in, in a process of its own with a throwaway home|
|[`service.ts`](service.ts)|Sign-ins, accounts, runner tokens, and the routes a runner calls|
|[`vault.ts`](vault.ts)|Each person's accounts, sealed with a key of their own|

- **A sign-in is a few events**: show this page (and code), ask this, give me what you pasted, done or failed. The app answers or cancels. Cancel and expiry kill the process, in under 0.1 s.
- **A process for each sign-in** costs 0.4 to 0.7 s to start on a busy 8 core machine. It is needed: Cursor's flow keeps polling after it is told to stop; Google AI Ultra writes, in a file for the whole machine, the email of who has to consent again, and offers it to whoever signs in next; Antigravity runs a program.
- **The accounts of a person** are omp's own store, kept in memory and written as one file sealed with AES-256-GCM. The person's key is random, sealed with a master key, bound to their name. A copy of the folder shows no token, key, email or provider. omp's own sealing on disk would leave the email readable.
- **A runner holds a random token** naming providers and an end. The service keeps its hash. It reaches the model list and the model, through omp's gateway code run over that one person's store. A key in the service's environment serves nobody.
- **Revoked, expired or account removed**: the running answer is cut in well under a second, the provider is told to stop, and the next call gets 401.
- **Renewal** is omp's: one renewal when two runs ask at once, the new token on disk before it is used, and a login the provider ended shows as lost, with the way to renew it: sign in again.

## `omp auth-broker` and `omp auth-gateway`

Read in the source and run in the checks.

|||
|---|---|
|`auth-gateway` does well|Translates the OpenAI, Anthropic and omp wire forms, renews, keeps tokens from clients, drops the headers and billing options of a limited client, takes a client table of hashed tokens|
|It cannot|Tie a client to an API key: a client bound to accounts gets no key at all, a client with none uses anybody's. It has no end date for a token, and a client taken away keeps its running answer. The command reads the table every 10 s|
|`auth-broker`|Gives whoever holds its one token every access token and API key in clear (renewal tokens withheld). Its token must never reach a runner|
|We use|The gateway's router as a library, one for each person, over that person's store. Neither server|
|We write|People, sealing, sign-in events, tokens with scope and end, cutting running answers, hiding tokens from errors and logs|

## What was learned

- **A provider's error can carry the person's token to the runner and into the log.** omp passes the provider's words on and logs them. The service takes the person's tokens out of every answer, and receives omp's log records itself.
- **omp reaches Anthropic through a transport of its own**, not the global `fetch`. A stand-in has to be given to it. In the first run of the checks it was not, and calls with invented tokens reached Anthropic, which refused them.
- **omp's sign-in prompts are English sentences** and it does not mark keys as secret. The product writes its own words for each kind, in both languages.
- **omp has no "is a subscription" field.** It says so for two providers. The column in the list reads the name for the rest, and says so. The product needs a column of its own.
- **Some providers ship no list of models** (`models to be discovered` in the list): the service must run omp's discovery for them. Not done.
- **omp gives a device id per machine** to some providers. Sign-ins here get a new one each time; renewals share the service's. Whether a provider minds one machine serving many people is not known.

## The page for real accounts

`bun main.ts page` serves it on 127.0.0.1 (port 8911, or `PORT`), in Italian, with Claude and ChatGPT first. It prints two links, for a computer and for a phone, each good once; behind a proxy, keep the part from `?`. All its addresses are relative. The accounts are sealed in a temporary folder under a key held in memory, and go when the page stops. It prints what happened and never a secret.

What the person does:

- **Claude** (return to `localhost:54545`): press «Accedi con Claude», open the page, sign in and confirm. The browser goes to a `localhost` address that does not load. Copy the whole address, paste it, press «Conferma».
- **ChatGPT** (device code): press «Accedi con ChatGPT», copy the code, open the page, sign in, paste the code. The page updates by itself. It has to be switched on first, in ChatGPT's security settings.
- **ChatGPT, the other way** (return to `localhost:1455`): «Accedi a ChatGPT dal sito, senza codice», then as for Claude.
- Then «Invia un messaggio di prova» and «Rinnova l'accesso».

## With real accounts

Tried once, on 31 December 2026, by one person with their own plans, all from a phone. The service ran on a rented server.

||Claude|ChatGPT|
|---|---|---|
|Sign-in|Pasted `localhost` address, 55 s from the button|Pasted `localhost` address, 19 s from the button|
|Test message|Answered|Answered|
|Renewal, twice, with a message in between|Worked, and the message was answered with the new token|The same|

ChatGPT's device code could not be used: it works only for who has switched it on in ChatGPT's security settings, and this person had not. Most people will not have either. So the app offers the site first, and the code as the second way, saying before the person starts that it needs that setting. The code itself is still to be tried with a real account. The renewals were asked right after the sign-in, not at the end of a token's life.

## What this does not prove

Everything about the other providers, because the stand-ins were written from omp's code and agree with it by construction:

- that each real sign-in still works as omp describes it, and accepts a paste from a person on another machine;
- that a provider does not block many people from one address, and that nothing changes after days of use;
- what each plan allows and how long a login lasts (Claude ends it after 30 days, Google AI Ultra after 7). omp marks some sign-ins as at the person's own risk, and the page asks for a yes before them;
- the real programs on a runner through our token: with real accounts only the service's own test message was sent.

Also not tried: more than one replica of the service (omp's store is synchronous, so the database would hold each person's sealed file behind a lock of ours), tokens that survive a restart (they do not: a runner asks again), an iPhone, an app that catches the return on a real phone, the model routes of providers with their own wire (Bedrock, Cursor, Kiro, Gemini), images and speech.

## Run it

`bun install`, then `OMP_BIN=<real omp binary> bun main.ts`. `bun run check` type-checks it. Every check runs against the stand-ins in a home of its own, costs nothing and takes 30 to 90 seconds; without `OMP_BIN` or `omp` on the path the check with the real omp is skipped. `bun main.ts table` remakes `providers.md` after an omp update. `phone/run.sh` needs the Android SDK and an emulator image.
