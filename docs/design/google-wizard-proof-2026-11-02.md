# Google wizard proof: a Docker-in-Docker server, 2026-11-02 (LOR-800)

The proof ran in a throwaway `docker:dind` container (no bind mount, memory off: no Hindsight, no browser harness), under the box's Docker-in-Docker lock:
`deploy/install/google-proof.sh --head-image assistant-librechat:v0.8.8-product.202611020411.776f396 --log ~/.cache/renders/lor-800/google-proof.log`.
The services image was built from this branch (`docker build --target services`); the head is a base image of main (the proof does not exercise the fork's new wizard); the Google Workspace
image is the one `compose.yml` pins (`ghcr.io/taylorwilsdon/google_workspace_mcp:1.28.0@sha256:56f120ec...`), streamed in from this machine's store, not pulled: the dind held that exact
reference after the stream. `install.sh` ran on the compose profile (`harness: container`), trimmed to the dispatch and Settings services, with one Google account added the old way. The excerpts
are from the last complete run: all five sections PASS, 15 minutes 6 seconds, and the dind, its network, its volume and the services image were removed at the end ("no container, network, volume,
image or temporary directory of this run is left"). The full log is `~/.cache/renders/lor-800/google-proof.log` (468 lines). Nothing of the box's own installation was started, stopped or read.

## What was proven, and how

| Claim | Where |
| --- | --- |
| a person who holds `connectors.add_supported` only is refused the client upload, the sign-in and the addition (403 naming `credentials.write`); one who holds `connectors.add_custom` and `credentials.write` is refused the same three (403 naming `connectors.add_supported`); the audit trail records six refusals, no revision moved, no file was made, and the stand-in for Google saw nothing | 2 |
| the wizard's run, as a person who holds `connectors.add_supported`, `credentials.write` and `browsers.add`, with no hand edit of the tenant file: the state (`nextPort` 8772, the first account ready), the catalog entry (no `url`, no `host`, `hosted`, `added: []` until it is added), the refusals of the client file (`not_json`, `not_desktop`, `no_client`, `bad_server`, `exists`), the client file sealed by the vault, the change exactly as the contract builds it, the job to `done`, the container recreated (its id and its `com.assistant.gws-accounts` label moved), both accounts healthy and pinned from their first start, `added: ["gws-work"]` | 3 |
| the sign-in: the link is at `accounts.google.com` and names the client id of the uploaded file (so the vault's file reached the container opened), PKCE S256, the pinned address as `login_hint`; the proof's driver acts as the person's browser (opens the link at the stand-in, reads the 302 to `http://localhost:8772/oauth2callback?...`, pastes it) and the flow ends `signed-in` as the pinned address; the stand-in saw the code exchange with the id and secret of the uploaded file and a valid S256 verifier | 3 |
| `list_calendars` through the head's check route as the person (`connected`, 87 tools, the call ok, a tool that sends refused with 400), the same straight at the account's port (the stand-in's calendars come back, and the stand-in saw the call with the account's own token), `tools/list` on both accounts, `assistant doctor` exit 0 with a passing `tools/list` row for each hosted server | 4 |
| the first account still has its own pin: a call on its port for the new address is refused by the guard, naming the new account's server ("call gws-work instead, which already holds that account") | 4 |
| a second sign-in for the same account while another is open is refused for another person (409 `flow_busy`, and 404 on the other person's flow for reading, cancelling and pasting); the wrong account fails `wrong_account`; a refused consent is `denied`; seven addresses that are not the flow's are `bad_address` (soft: the flow keeps waiting) and neither the stand-in nor the container saw anything | 5 |
| the first account signs in as itself, both are checked through the head, and each guard refuses the other's address naming the other's server | 5 |
| the client secret, the authorization codes, the PKCE verifiers, the states and the tokens of the run are in no `docker inspect` command or environment, container log (settings, head, gws-accounts), audit entry, job record, history commit or answer of a route, and the only files that hold them are the ones the design puts them in | 6 |

## 0. What is the product and what is a double

The product: the services image built from this checkout, `install.sh`, the Settings service and its Google routes (`GET /v1/google-accounts`, the client file, the changes, the jobs, the sign-ins),
the catalog entry, the vault, the render and `gwsAccountsDigest`, the `gws-accounts` container (the pinned image, `packages/gws`: the supervisor and the guard), the head's check route and the roles of
the tenant file. Every step goes through a door a person uses: the Settings HTTP API with the bearer the head holds and a signed identity, and the head's routes with a session of that person.

The doubles, all in `packages/install/google-proof/` and `packages/install/google-proof.mjs`:

- **A stand-in for Google** (`stub-google.mjs`, plain Node, HTTPS on 443, tested in `stub-google.test.mjs` with a real HTTPS client). It answers for `accounts.google.com` (`/o/oauth2/auth`: the consent
  with nobody to click, signing in the account `login_hint` names, `access_denied` for an account that refuses, 400 and no redirect for an unknown client or a redirect that is not
  `http://localhost`), `oauth2.googleapis.com` (`POST /token`: `authorization_code` and `refresh_token`, strict about the client id and secret of the client files the run made, the code (single use, one
  minute, bound to client, redirect and challenge) and the PKCE S256 verifier) and `www.googleapis.com` (`/oauth2/v2/userinfo` and `/calendar/v3/users/me/calendarList`, the two calls the real
  server makes; the first run against the real image showed nothing else is asked for these steps). Its log holds the class of each request, never a secret; the secrets it was handed go to a file of
  its own, which the evidence reads.
- **A throwaway CA** made by each run, signing the stand-in's certificate; the dind's hosts file names the three Google hosts as the stand-in (`127.0.0.1`).
- **The proof's own layer on the dind's copy of `compose.yml`.** The `gws-accounts` container runs on the host network and `compose.yml` fixes its environment, so the proof adds, to ITS COPY inside the
  dind (the product copy `install.sh` makes, which every later `up` reads), three environment variables (`SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `HTTPLIB2_CA_CERTS`) pointing at a bundle of the image's own
  certifi plus the throwaway CA, and a read-only mount of it. The bundle lives under `<root>/product/proof-ca`: the docker guard refuses a bind source outside the install's own directories, and
  refused the first place the proof used. A real install needs none of this: its sign-in reaches the real Google.
- **The person's browser** is the proof's driver. It opens the link at the stand-in, reads the redirect and pastes its address (the paste path).
- **The head is a base image of main**, not the fork's new wizard, so the head proxy's new routes are not in it and the Settings routes are called directly with the bearer and the signed identity, as
  the head does. The worker image is the services image under another tag: no coding agent runs.
- **No model**, and the tenant is trimmed to the dispatch and Settings services (the connector proof's trimming, imported as it is).

## 1. The doors (2)

```
owner: settings.read, settings.write, credentials.write, users.manage, connectors.add_supported, connectors.add_custom, browsers.add
keyholder: settings.read, credentials.write, connectors.add_supported, browsers.add
supporter: settings.read, connectors.add_supported
custom: settings.read, credentials.write, connectors.add_custom
the supporter (holds connectors.add_supported only):
  GET /v1/google-accounts -> 403 this needs the credentials.write capability
  PUT /v1/google-accounts/client {server: gws-work, file: <the client JSON>} -> 403 this needs the credentials.write capability
  POST /v1/google-accounts/sign-ins {server: gws-main} -> 403 this needs the credentials.write capability
  POST /v1/changes {the Google account gws-work, mounted on the first voice} -> 403 this account does not hold credentials.write
the custom person (holds connectors.add_custom and credentials.write, not the supported addition): the same four -> 403 ... connectors.add_supported
nothing was saved: revision 04d8b65 before and after, no server gws-work, no file google-client-gws-work.secret under the credentials root
the stand-in's log, after the refusals: 0 requests
```

## 2. The wizard's run (3)

```
GET /v1/google-accounts -> 200 {"enabled":true,"nextPort":8772,"taken":["websearch","dispatch","gws-main"],"accounts":[{"server":"gws-main","email":"main@example.test","port":8771,"ready":true}],"browsers":{"enabled":false,"canMake":true}}
GET /v1/connectors/catalog -> google-workspace: url null, host null, auth.kind hosted, ports 8771 to 8779, 7 APIs, 7 steps of words, check list_calendars, added []
PUT /v1/google-accounts/client: not JSON -> 422 not_json; a Web client -> 422 not_desktop; no secret -> 422 no_client; "Not A Name" -> 422 bad_server; gws-main -> 409 exists
PUT /v1/google-accounts/client {server: gws-work, file: <the JSON>} -> 200 {"saved":true,"clientFile":"google-client-gws-work.secret"}
  the file under the credentials root: 266 bytes, begins "assistant-vault:v1:", mode 600, holds the secret: false, holds the client id: false
the gws-accounts container before: e3a30892731f, healthy, label com.assistant.gws-accounts=242264b43152b1d6
POST /v1/changes -> 200, restart class render, job ...: done; steps: apply:render (no doctor) ok, units (+0 -0) ok, apply:doctor ok
the gws-accounts container after: 7fd8ea8c61ea, healthy, label 1890a17aafdf8e6f
gws-accounts: gws-work listening on 127.0.0.1:8772 / gws-guard: pinned gws-work to work@example.test / gws-guard: pinned gws-main to main@example.test
GET /v1/google-accounts -> nextPort 8773, both accounts ready
GET /v1/connectors/catalog: google-workspace.added = ["gws-work"]
POST /v1/google-accounts/sign-ins {server: gws-work} -> 200 waiting, link https://accounts.google.com/o/oauth2/auth (response_type, client_id, redirect_uri, scope, state, code_challenge, code_challenge_method, access_type, prompt, login_hint)
the owner reads the keyholder's sign-in -> 404 There is no such sign-in.
GET accounts.google.com/o/oauth2/auth -> 302 http://localhost:8772/oauth2callback (state, code, scope)
POST /v1/google-accounts/sign-ins/<id>/address {address: <that address>} -> 200 {"status":"signed-in","code":null,"as":"work@example.test","email":"work@example.test","link":null}
stub| accounts.google.com authorize: client work ok, PKCE S256, account work@example.test -> 302
stub| oauth2.googleapis.com token authorization_code: client work ok, PKCE verified, account work@example.test, secret in the basic -> 200
stub| www.googleapis.com userinfo: credential ok, account work@example.test -> 200
(56 answers read in this phase, 7 secrets of the run looked for in them: none held)
```

The job is the ordinary one: `apply:render` runs the render and `docker compose up -d`; the recreation is compose's, because the digest of the accounts and their client files is a label of the container.
The proof compares the container's id and that label before and after. The secret the container sent in the token request (in the Basic header, as google-auth-oauthlib sends it) is the one in the
file the person uploaded: the stand-in compares it with the file the proof made, so the vault's envelope was opened by the render and reached the container as the plain copy.

## 3. The check, the first account, the guard (4)

```
POST /api/tenant/connectors/gws-work/check {tool: list_calendars} -> 200 {"ok":true,"state":"connected","tools":87,"call":{"ok":true}}
POST /api/tenant/connectors/gws-work/check {tool: send_gmail_message} -> 400 {"ok":false,"code":"tool_not_free"}
GET /v1/state connectorChecks.gws-work: {"ok":true,"tools":87,"asks":51,"call":{"ok":true}}
stub| www.googleapis.com /calendar/v3/users/me/calendarList: credential ok, account work@example.test, 2 calendars -> 200
gws-work (127.0.0.1:8772) tools/list -> 87 tools; gws-main (127.0.0.1:8771) tools/list -> 87 tools
gws-work list_calendars {} -> Successfully listed 2 calendars for work@example.test: - "work@example.test" (Primary) - "Stub calendar of work"
gws-main list_calendars {user_google_email: work@example.test} -> isError true: gws-main is pinned to the Google account main@example.test and cannot act as work@example.test; call gws-work instead, which already holds that account.
doctor| server gws-main: pass (answers tools/list, 87 tools (a call needs the account's own sign-in, which doctor does not make))
doctor| server gws-work: pass (answers tools/list, 87 tools (...))
doctor| unit assistant-gws-accounts: pass
```

## 4. The cases that must fail (5)

```
keyholder POST /v1/google-accounts/sign-ins {server: gws-main} -> 200 waiting
owner (every capability) POST the same, while the keyholder's is open -> 409 flow_busy "Someone else is signing in to this account right now. Try again in a few minutes."
the owner can neither read, cancel nor give an address to the keyholder's sign-in (404 each)
the keyholder starts again: a new flow, and the earlier one is cancelled
another state / the other account's port / a host that is not localhost / another path / https / no code / not an address -> 200 waiting, code bad_address (each)
the stand-in for Google saw 0 requests meanwhile; the account's container saw 0 callbacks
the wrong account (login_hint replaced by other@example.test): POST .../address -> {"status":"failed","code":"wrong_account","as":"other@example.test"}
a consent that is refused (deny@example.test): -> {"status":"failed","code":"denied"}
gws-main signs in as itself -> signed-in as main@example.test; head check of gws-main and of gws-work -> ok
gws-work asked for main@example.test -> ... call gws-main instead, which already holds that account.
gws-main asked for work@example.test -> ... call gws-work instead, which already holds that account.
```

The wrong-account exchange is a good one at Google's side (Google cannot know the pin), so the stand-in issues a token for the stranger and the service refuses it afterwards: the flow fails and the
account is not reported signed in. A person who pasted an address that is not the flow's is told so and the flow goes on waiting.

## 5. Where the secrets are (6)

Seventeen secrets of seven kinds were made by the run and handed to the stand-in (the client secrets of the two accounts, three authorization codes, three PKCE verifiers, three states, three access tokens and
three refresh tokens). The sweep read 69 files and has a positive control (a file made for the purpose is found by the same sweep).

```
docker inspect of 11 containers: Path, Args, Cmd, Entrypoint, labels and binds: 0; Env of the containers other than the stand-in's: 0
  the Google accounts' container: its Env holds no client id or secret; its label com.assistant.gws-accounts is a hash
docker logs of 10 containers, the stand-in's excepted (assistant-gws-accounts: none; assistant-librechat: none; assistant-settings: none): 0
  lines of the redirect hand-over (`GET /oauth2callback?...`) in the Google accounts' log: 0 (uvicorn's access log is off: FASTMCP_LOG_LEVEL=WARNING in compose.yml)
  3 states of which the first 8 characters are logged by the server itself ("Auth flow started ... State: <8 characters>"): not the state
the audit trail (27 entries, google-account.client/list/sign-in.start/sign-in.end): 0; the 1 job record: 0; git log -p --all of the tenant repository (4 commits): 0; tenant.yaml: 0
the vault's file for the wizard's client (266 bytes, begins "assistant-vault:v1:", mode 600): 0 (sealed)
answers of the routes, per phase (the link of a flow, which carries Google's own state, taken out): 0 in each of the four phases that call routes
```

Where a secret IS, by design:

| Secret | Where | Mode |
| --- | --- | --- |
| the wizard's client secret | the vault envelope under the credentials root (sealed); the ONE plaintext copy is `<state>/svc/gws-accounts/credentials/<tenant>/google-client-gws-work.secret`, the read-only mount only the Google accounts' container is given, opened by the render on the administrator's side | 0600 |
| the client secret of the account added by hand | the plain file a person put under the credentials root, and its copy in the same mount (as before this change) | 0600 |
| a client secret | the environment of the account's own process inside the container (`/proc/<pid>/environ`), as before this change: the process of `gws-work` holds the work client's and not the main one's, the process of `gws-main` the reverse, and the supervisor, their parent, holds neither | |
| tokens, with the client id and secret they were issued to | `<data>/gws-accounts/<server>/credentials/<address>.json`, the Google Workspace server's own store | 0600 |
| the PKCE verifier and state of a sign-in that was started and not finished | `<data>/gws-accounts/<server>/credentials/oauth_states.json`, the server's own store; removed when a sign-in is consumed, and when its ten minutes end. The sweep found no verifier of a sign-in that completed (three did) | 0600 |
| the state, while a flow waits | the `link` of the flow (Google's authorization address): it is the person's browser's, and is taken out of the answers before they are counted | |
| the code, the verifier, the state | the stand-in for Google, which has to judge them, in its own secrets file | |

## What was not proven

- **The screen path.** A sign-in on a browser harness's screen (the service reads the address from the browser tab and hands it over) is NOT in this proof: a real Chrome in the browser container cannot
  reach the stand-in through the browser container's egress rules, and the proof has no browser harness. The tab-reading relay (`watch`, `redirectOf`) is proved by unit tests
  (`packages/settings/google-accounts.test.mjs`). The paste path, which has the same checks on the address, is what ran.
- **A real Google.** No real account signed in. The stand-in is written from the calls the real 1.28.0 image makes (read in the image's source and by running it: the authorization request, the
  Basic-authenticated code exchange with PKCE, userinfo, and the calendar list); Google's own error pages, consent screens, token lifetimes and the "unverified app" warning were not seen. The client
  file is a Desktop app's by shape only.
- **The fork's wizard.** The head is a base image of main: the new wizard's React steps, the head proxy's new routes (`tenantSettings.js`) and the Italian strings are not exercised here.
- **The refresh of an expired token** was exercised in the stand-in's tests and not through the real server (the access token lives an hour; the proof ran for fifteen minutes).
- **A concurrent second wizard run** (a third account) and the ports 8773 to 8779.

## What the runs found

- **The Google accounts' container logged the authorization code and the state** (found by running the real flow against the stand-in before the evidence phase existed): uvicorn's access log prints the
  redirect hand-over, `INFO: 127.0.0.1:... - "GET /oauth2callback?state=<state>&code=4%2F0A<code>&scope=... HTTP/1.1" 200 OK`, in `docker logs assistant-gws-accounts`. Setting
  `FASTMCP_LOG_LEVEL=WARNING` (FastMCP hands it to uvicorn; the workspace server's own lines follow `WORKSPACE_MCP_LOG_LEVEL` and are unchanged) removes those lines. It is now in `compose.yml`, and the
  evidence phase counts the request lines of the hand-over in that log (0).
- **The docker guard refuses a bind source outside the install's own directories.** The proof's CA bundle was first mounted from the dind's `/root`; the job's `up` failed with `docker-guard: mount source
  /root/proof/ca is outside the install's own directories`, and the change stayed saved with a failed job. The proof's own; the guard is right.
- **The first start of the Google server takes one to two minutes on a loaded box.** `assistant up` ran `doctor` while the recreated container was still `unhealthy` (its healthcheck refused
  connections until both processes finished importing) and exited 1. The proof now recreates the one container with `docker compose up -d gws-accounts` and waits for it to be healthy, and the wizard
  phase waits up to eight minutes for the recreated container. A wizard that polls `GET /v1/google-accounts` sees `ready: false` for that time, which is what `ready` is for.
- **A person who holds `connectors.add_supported` and `credentials.write` cannot record the check of the account added by hand.** `POST /api/tenant/connectors/gws-main/check` as that person is
  `403 this account does not hold connectors.add_custom`: the account is not the catalog's (its client file is not named after it), so the Settings service treats it as a custom connector. The
  owner's check passes. Expected by the design of `catalog.match`, and noted because the proof had to use the owner for that account.
- **A wrong-account sign-in leaves the stranger's sign-in in the account's store.** After `wrong_account`, `<data>/gws-accounts/gws-main/credentials/other@example.test.json` holds a refresh token of
  the other Google account (the server stores a sign-in under whatever address Google reports; `docs/servers/settings.md` says this is harmless, and it is: the guard refuses that address). Its refusal
  message reads "gws-main is pinned to the Google account main@example.test and cannot act as other@example.test; call gws-main instead, which already holds that account", because the sibling lookup
  finds the stray file in the account's own store: the sentence is wrong for that address.
- **gws-main was started more than once in the recreated container, and the proof did not capture why.** In the last run the container's log holds six `gws-accounts: gws-main listening` lines and
  one for `gws-work`, and the guard of `gws-main` is pid 49 or 51 where the first start would be pid 8 (also in the earlier run that ended in the evidence phase); both accounts were healthy and answering
  by the time the proof asked. The supervisor restarts a child that exits, and the proof's log filter showed only the `listening` and `pinned` lines, not the exit lines. Two accounts idle in the same
  image, run standalone with `--memory 1g`, took 231 MiB, started once and were not restarted, so a memory limit does not explain it at two accounts [INFERENCE: a port still held by the process of the
  container the job replaced is the other candidate]. The next run should print `docker logs assistant-gws-accounts` lines that match `exited with|Startup aborted|starting it again` after the recreate.
- **The container's memory limit is 1 GiB and the catalog allows nine accounts.** An idle account process is about 124 MiB (measured: two idle processes, 231 MiB for the container); nine would be about
  1.1 GiB before any tool runs [INFERENCE from the two-account measurement].
- **The machine's disk filled during one attempt** (`ENOSPC` creating the proof's own stage directory: the box was at 99% with other agents' builds on it). The proof re-ran after the box's docker
  build cache older than three hours was pruned (`docker builder prune --filter until=3h`).
