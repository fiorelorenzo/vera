# GitHub App proof: a Docker-in-Docker server, 2026-11-03 (LOR-813)

The proof ran in a throwaway `docker:dind` container (Docker 29.9.2, no bind mount, removed afterwards with its volumes and the images it was given), under the box's Docker-in-Docker lock:
`deploy/install/github-proof.sh --head-image <the head's base image built from this branch's tree>`. The product images were built from this branch (`docker build --target services` and
`--target worker`) and streamed in; `install.sh` ran on the compose profile (`harness: container`, the standard preset trimmed to the dispatch service and the Settings service). Nothing of the box's
own installation was started, stopped, changed or removed. The run below is the fifth complete one: the four before it found, in order, a race in the stand-in (it read its control file before the proof
copied it in), **a real defect of the product** (the agents' docker guard refused `ASSISTANT_RUN_CHANNEL`, `ASSISTANT_RUN_KEY` and `ASSISTANT_GITHUB_HOST` as product names, so a run on a covered repository
never started: fixed in `packages/install/docker-guard.mjs` with a test), a wrong expectation of the proof (the pull request's head is `dispatch/<name>`) and a missing import in the evidence step.

## What was proven, and how

| Claim | Evidence below |
| --- | --- |
| an administrator makes the app through GitHub's manifest flow; the manifest is public, asks for contents and pull requests write and metadata read, has no webhook, and names three addresses on the installation's domain | "1-3" |
| the head's callback is the check of the flow: a browser with another binding, a spent state, no cookie at all and a replay complete nothing, GitHub is never asked to convert their codes, and exactly one app is made | "1-3" |
| the app's secrets are sealed by the vault (`app.json` holds one `assistant-vault:v1:` blob), the stand-in judged the app's signed token | "1-3" |
| two people connect their own GitHub; another person's state completes nothing and spends the state; a replay is refused; each token pair is sealed per person; access tokens are renewed by their single-use refresh token | "4-6" |
| a person is allowed on the repository she can push to and the app is installed on, refused on one she can only read, refused on one the app is not installed on, each with words that say what to do; another person's connection is never used | "4-6", "8" |
| the installation clones with a read-only installation token narrowed to the one repository | "4-6" |
| a run's token is narrowed to exactly one repository, runs out while the run works, and the run still pushes (a second installation token), reads with `gh`, and opens its pull request; the oldest token replayed is a 401 | "7" |
| the pull request's author is the person (her own user token, held by the Settings service; no request of the agent carried it), for each of two people | "7", "8" |
| the agent's container has an address and a key for its channel and no token; no secret and no token of the app or of a person is in any inspect, argument, log, record, file or answer | "7", "10" |
| a disconnect revokes the person's token at GitHub and the next run is refused with the words that say to connect | "9" |

## 0. What is the product and what is a double

The product: the two images, `install.sh`, the head (its three callback routes, driven over loopback with the cookie the head set), the Settings service and its GitHub routes, the dispatch service (reservation
check, clone, run channel and its `github-token` route, `open_pull_request`, supervisor, the agent container made through the agents' docker guard), the worker image's git credential helper and `gh` wrapper,
the tenant's history and the audit trail. The doubles, all in `packages/install/github-proof/` and `packages/install/github-proof.mjs`: a stand-in for a GitHub Enterprise server on `git.stub.test` over HTTPS
(`github-model.mjs`, the parts of GitHub the app touches, behind `stub-github.mjs` with git smart HTTP; installation tokens live **20 s** and a person's access token **45 s**, so what an hour and eight hours are on
GitHub shows within a minute), a throwaway CA trusted by an extra layer of both images, the browser (`steps.mjs` follows the redirects the stand-in answers, as a signed-in person named by a header), and the coding
agent (the worker image's Claude Code ACP entry replaced by `packages/acp-client/fake-agent.fixture.mjs`, which runs the commands its script names and calls the run channel's `open_pull_request` as a model's client would).

## Result

```
[08:11] PASS 10. no secret and no token of the app or of a person is anywhere it should not be
[08:25] cleanup: no container, network, volume, image or temporary directory of this run is left
[08:25] PASS  1-3. an administrator makes the GitHub app through the manifest flow, through the head's callback; it is installed on an organisation (2 s)
[08:25] PASS  4-6. two people connect their own GitHub, a state of another's completes nothing, tokens are renewed; the repositories are cloned with a token of the app (19 s)
[08:25] PASS  7. alice's run on widgets: a token narrowed to that repository, renewed past its own lifetime, push, gh and the pull request as alice (34 s)
[08:25] PASS  8. a run on a repository she can only read, one the app is not on, and a person with no access are refused at reservation, with words (35 s)
[08:25] PASS  9. alice disconnects: her token is revoked and her next run is refused (1 s)
[08:25] PASS  10. no secret and no token of the app or of a person is anywhere it should not be (7 s)
[08:25] RESULT: PASSED after 08:25
```

## The proof's output, from the first phase to the evidence (the install's own lines are left out; lines cut at 330 characters)

```
[06:32] == 5. what an administrator and the agents do with it
[06:32] == 1-3. an administrator makes the GitHub app through the manifest flow, through the head's callback; it is installed on an organisation
[06:32]   == 1. there is no GitHub app yet
[06:33]   GET /v1/github (the owner) -> 200 {"enabled":true,"host":"github.com","hosts":["github.com","git.stub.test"],"canManageApp":true,"canConnect":true,"app":null,"me":{"state":"not_connected","login":null,"connectedAt":null}}
[06:33]   GET /v1/github (alice, a member) -> 200 {"canManageApp":false,"canConnect":true,"app":null}
[06:33]   POST /v1/github/app/start (alice) -> 403 forbidden
[06:33]   POST /v1/github/user/start (alice, no app yet) -> 409 no_app: An administrator has not created this installation's GitHub app yet. Ask them to create it in Settings, Repositories, then ask again.
[06:33]   == 2. the administrator makes the app through GitHub's manifest flow
[06:33]   on the stand-in before the product is involved: an-admin {}; alice-gh {"acme/widgets":"write","acme/gadgets":"read","acme/open":"write"}; bob-gh {"acme/gadgets":"write"}
[06:33]   POST /v1/github/app/start {host git.stub.test, org acme} -> 200: the form is posted to https://git.stub.test/organizations/acme/settings/apps/new; the manifest:
[06:33]     name "Proof coding agents", public true, permissions {"contents":"write","pull_requests":"write","metadata":"read"}, events [], webhook none
[06:33]     redirect_url https://proof.example.test/api/tenant/github/app/callback
[06:33]     callback_urls ["https://proof.example.test/api/tenant/github/user/callback"], setup_url https://proof.example.test/api/tenant/github/installed
[06:33]   GitHub answered the form with a redirect to https://proof.example.test/api/tenant/github/app/callback carrying a one-time code and the state (two forms were posted: a first one for the wrong browser, a second for the real one)
[06:33]   the head's callback, followed by a browser with another binding -> 302 to /settings?area=repositories&github=error&reason=bad_state
[06:33]   the same link, followed again by the browser that started it -> 302 to /settings?area=repositories&github=error&reason=bad_state (the first attempt spent the state)
[06:33]   the second form's link with no cookie at all -> 302 to /settings?area=repositories&github=error&reason=bad_state
[06:33]   GET /v1/github after those three refusals: app null (nothing was converted at GitHub, nothing stored)
[06:33]   the second form's link, followed by the browser that started it -> 302 to /settings?area=repositories&github=app; the cookie is cleared
[06:33]   the same link once more (a replay) -> 302 to /settings?area=repositories&github=error&reason=bad_state
[06:33]   == 3. what the area shows, and where the secrets are
[06:33]   GET /v1/github (the owner) -> {"state":"ok","name":"Proof coding agents","slug":"proof-coding-agents","htmlUrl":"https://git.stub.test/apps/proof-coding-agents","installUrl":"https://git.stub.test/apps/proof-coding-agents/installations/new","ownerLogin":"acme","installations":[{"id":102,"account":"acme","type":"Organiz
[06:33]   <state>/settings/github/app.json: 2673 bytes, mode 600; the secrets are in one blob that begins "assistant-vault:v1:amj3bN…"; the keys of the file: version, host, id, slug, name, clientId, ownerLogin, createdAt, secrets
[06:33]   the stand-in made 1 app (proof-coding-agents, owner acme (Organization), callback ["https://proof.example.test/api/tenant/github/user/callback"])
[06:33]   the app's setup address on the head (GitHub's redirect after an install) -> 302 to /settings?area=repositories&github=installed
[06:33]   POST /v1/github/app/start while the app stands -> 409 app_exists
[06:33]   (14 answers read in this phase; 2 secrets the stand-in has issued so far; answers holding one: 0)
[06:33] the stand-in's log, after the app was made and installed: 5 requests
[06:33]   stub| POST /organizations/acme/settings/apps/new manifest {"name":"Proof coding agents","public":true,"permissions":{"contents":"write","pull_requests":"write","metadata":"read"},"redirect_url":"https://proof.example.test/api/tenant/github/app/callback","callback_urls":["https://proof.example.test/api/tenant/github/use
[06:33]   stub| POST /organizations/acme/settings/apps/new manifest {"name":"Proof coding agents","public":true,"permissions":{"contents":"write","pull_requests":"write","metadata":"read"},"redirect_url":"https://proof.example.test/api/tenant/github/app/callback","callback_urls":["https://proof.example.test/api/tenant/github/use
[06:33]   stub| POST /app-manifests/459ef42b32e155d8adfc/conversions: none -> 201
[06:33]   stub| GET /app: app -> 200
[06:33]   stub| GET /app/installations: app -> 200
[06:33] manifest conversion: 1 request(s) to POST /app-manifests/<code>/conversions, 1 served (only the real browser's callback reached GitHub; the callbacks refused by the head or by Settings never did)
[06:33] calls made with the app's signed token: 2, answered 200 (/app; /app/installations)
[06:34] the sweeps now look for 2 secrets and tokens the stand-in has issued
[06:34] PASS 1-3. an administrator makes the GitHub app through the manifest flow, through the head's callback; it is installed on an organisation
[06:34] == 4-6. two people connect their own GitHub, a state of another's completes nothing, tokens are renewed; the repositories are cloned with a token of the app
[06:34]   == 4. two people connect their own GitHub
[06:34]   alice's address at GitHub: https://git.stub.test/login/oauth/authorize?client_id=<the app's>&redirect_uri=https://proof.example.test/api/tenant/github/user/callback&state=<single use>
[06:34]   alice's callback followed by bob's browser (bob's cookie) -> 302 to /settings?area=repositories&github=error&reason=bad_state
[06:34]   alice's own browser then follows it -> 302 to /settings?area=repositories&github=error&reason=bad_state (the state was spent by the attempt)
[06:34]   GET /v1/github (alice) -> me {"state":"not_connected","login":null,"connectedAt":null}: nothing stored for her
[06:34]   alice starts again and her browser follows the link -> 302 to /c/new?settings=account&github=connected
[06:34]   the same link once more -> 302 to /settings?area=repositories&github=error&reason=bad_state
[06:34]   bob's browser follows his own link -> 302 to /c/new?settings=account&github=connected
[06:34]   GET /v1/github (alice) -> me {"state":"ok","login":"alice-gh","connectedAt":"2026-11-03T11:49:10.854Z"}
[06:34]   GET /v1/github (bob) -> me {"state":"ok","login":"bob-gh","connectedAt":"2026-11-03T11:49:10.899Z"}
[06:34]   <state>/settings/github/users: 2 files, one per person, each 462 bytes, 468 bytes; sealed: true
[06:34]   == 5. who may use which repository (the app is installed on widgets and gadgets; GitHub says what each person can push to)
[06:34]   POST /v1/github/access (alice, acme/widgets) -> {"allowed":true,"code":"ok","message":""}
[06:34]   POST /v1/github/access (alice, acme/gadgets) -> {"allowed":false,"code":"no_push","message":"Your GitHub account cannot push to acme/gadgets. Ask an owner of the repository for write access, then ask again."}
[06:35]   POST /v1/github/access (alice, acme/open) -> {"allowed":false,"code":"not_installed","message":"The GitHub app is not installed on acme/open. Ask an owner of acme to install it (https://git.stub.test/apps/proof-coding-agents/installations/new), then ask again."}
[06:35]   POST /v1/github/access (bob, acme/widgets) -> {"allowed":false,"code":"no_push","message":"Your GitHub account cannot push to acme/widgets. Ask an owner of the repository for write access, then ask again."}
[06:35]   POST /v1/github/access (bob, acme/gadgets) -> {"allowed":true,"code":"ok","message":""}
[06:35]   == 6. the repositories are added, and the installation clones them with a token of the app
[06:35]   POST /v1/repos {url https://git.stub.test/acme/widgets} -> 201 {"name":"widgets","url":"https://git.stub.test/acme/widgets","roles":null}
[06:36]   POST /v1/repos {url https://git.stub.test/acme/gadgets} -> 201 {"name":"gadgets","url":"https://git.stub.test/acme/gadgets","roles":null}
[06:37]   POST /v1/repos {url https://git.stub.test/acme/open} -> 201 {"name":"open","url":"https://git.stub.test/acme/open","roles":null}
[06:37]     GET /v1/repos: widgets ready, gadgets pending, open pending
[06:42]     GET /v1/repos: widgets ready, gadgets pending, open pending
[06:47]     GET /v1/repos: widgets ready, gadgets pending, open pending
[06:52]     GET /v1/repos: widgets ready, gadgets ready, open ready
[06:52]   GET /v1/repos (the owner, who has not connected) -> widgets {"state":"ready","installed":true,"use":{"allowed":false,"code":"not_connected","message":"Your GitHub account is not connected. Connect it in Settings, Account, GitHub, then ask again."},"setup":{"command":"pnpm install","source":"lockfile"}}
[06:52]   GET /v1/repos (the owner, who has not connected) -> gadgets {"state":"ready","installed":true,"use":{"allowed":false,"code":"not_connected","message":"Your GitHub account is not connected. Connect it in Settings, Account, GitHub, then ask again."},"setup":{"command":null,"source":"none"}}
[06:52]   GET /v1/repos (the owner, who has not connected) -> open {"state":"ready","installed":false,"use":{"allowed":false,"code":"not_connected","message":"Your GitHub account is not connected. Connect it in Settings, Account, GitHub, then ask again."},"setup":{"command":null,"source":"none"}}
[06:52]   list_repos (alice) -> [{"repo":"gadgets","description":null,"github":{"state":"blocked","code":"no_push","message":"Your GitHub account cannot push to acme/gadgets. Ask an owner of the repository for write access, then ask again."}},{"repo":"open","description":"A repository this server serves to anyone.","github":{"st
[06:52]   (26 answers read in this phase; 18 secrets the stand-in has issued so far; answers holding one: 0)
[06:52] the stand-in's log, after the two people connected, were asked about, and the repositories were cloned: 27 requests
[06:52]   stub| GET /login/oauth/authorize: browser as alice-gh -> 302
[06:52]   stub| GET /login/oauth/authorize: browser as bob-gh -> 302
[06:52]   stub| GET /login/oauth/authorize: browser as alice-gh -> 302
[06:52]   stub| POST /login/oauth/access_token (code): none as alice-gh -> 200
[06:52]   stub| GET /user: user:8e9ce6ff as alice-gh -> 200
[06:52]   stub| POST /login/oauth/access_token (code): none as bob-gh -> 200
[06:52]   stub| GET /user: user:60a1f93f as bob-gh -> 200
[06:52]   stub| POST /login/oauth/access_token (refresh): none as alice-gh -> 200
[06:52]   stub| GET /repos/acme/widgets/installation: app -> 200
[06:52]   stub| GET /repos/acme/widgets: user:c2589823 as alice-gh -> 200
[06:52]   stub| POST /login/oauth/access_token (refresh): none as alice-gh -> 200
[06:52]   stub| GET /repos/acme/gadgets/installation: app -> 200
[06:52]   stub| GET /repos/acme/gadgets: user:e221bdc7 as alice-gh -> 200
[06:52]   stub| POST /login/oauth/access_token (refresh): none as alice-gh -> 200
[06:52]   stub| GET /repos/acme/open/installation: app -> 404
[06:52]   stub| POST /login/oauth/access_token (refresh): none as bob-gh -> 200
[06:52]   stub| GET /repos/acme/widgets: user:776c6c0d as bob-gh -> 404
[06:52]   stub| POST /login/oauth/access_token (refresh): none as bob-gh -> 200
[06:52]   stub| GET /repos/acme/gadgets: user:a33a3cac as bob-gh -> 200
[06:52]   stub| POST /app/installations/102/access_tokens narrowed to acme/widgets, {"metadata":"read","contents":"read"}: app -> 201
[06:52]   stub| git fetch acme/widgets: installation:4fbed15c -> 200
[06:52]   stub| git fetch acme/widgets: installation:4fbed15c -> 200
[06:52]   stub| git fetch acme/widgets: installation:4fbed15c -> 200
[06:52]   stub| POST /app/installations/102/access_tokens narrowed to acme/gadgets, {"metadata":"read","contents":"read"}: app -> 201
[06:52]   stub| git fetch acme/gadgets: installation:4beb0fd4 -> 200
[06:52]   stub| git fetch acme/gadgets: installation:4beb0fd4 -> 200
[06:52]   stub| git fetch acme/gadgets: installation:4beb0fd4 -> 200
[06:52] the person's token endpoint: 2 code exchanges, 5 renewals (the access token lives 45 s on the stand-in, so it is renewed before its next use)
[06:52] clone of the private repositories: 6 authenticated request(s) served, every one with an installation token (acme/widgets installation:4fbed15c; acme/gadgets installation:4beb0fd4)
[06:52] installation tokens made: 2, each narrowed to acme/widgets {"metadata":"read","contents":"read"} | acme/gadgets {"metadata":"read","contents":"read"}
[06:53] the sweeps now look for 18 secrets and tokens the stand-in has issued
[06:53] PASS 4-6. two people connect their own GitHub, a state of another's completes nothing, tokens are renewed; the repositories are cloned with a token of the app
[06:53] == 7. alice's run on widgets: a token narrowed to that repository, renewed past its own lifetime, push, gh and the pull request as alice
[06:53]   == 7. alice's run on widgets: the token it is given runs out while it works, and it still pushes and opens its pull request
[06:54]   dispatch_repo_task {repo widgets, harness claude} as alice -> task-359b8667 on branch task-359b8667
[07:26]   task-359b8667: state finished, exit 0
[07:26]     agent | exit 0
[07:26]     agent | env names: ASSISTANT_GITHUB_HOST ASSISTANT_REPO_ROOT ASSISTANT_RUN_CHANNEL ASSISTANT_RUN_KEY 
[07:26]     agent | origin: https://git.stub.test/acme/widgets
[07:26]     agent | branch: dispatch/task-359b8667
[07:26]     agent | credential helper: assistant-github
[07:26]     agent | gh: /usr/local/bin/gh
[07:26]     agent | exit 0
[07:26]     agent | M pnpm-lock.yaml
[07:26]     agent | ?? PROOF.md
[07:26]     agent | exit 0
[07:26]     agent | Reset branch 'dispatch/task-359b8667'
[07:26]     agent | M	pnpm-lock.yaml
[07:26]     agent | c6336c2 proof: the stub agent edits PROOF.md
[07:26]     agent | exit 0
[07:26]     agent | git push origin HEAD (the first token):
[07:26]     agent | To https://git.stub.test/acme/widgets
[07:26]     agent |  * [new branch]      HEAD -> dispatch/task-359b8667
[07:26]     agent | exit 0
[07:26]     agent | waiting while the first installation token runs out (it lives 20 s on the stand-in)
[07:26]     agent | waited 26 s
[07:26]     agent | exit 0
[07:26]     agent | fa8ad90 proof: the stub agent works on
[07:26]     agent | git push origin HEAD (after the first token ran out):
[07:26]     agent | To https://git.stub.test/acme/widgets
[07:26]     agent |    c6336c2..fa8ad90  HEAD -> dispatch/task-359b8667
[07:26]     agent | exit 0
[07:26]     agent | gh api repos/acme/widgets (after the first token ran out):
[07:26]     agent | acme/widgets
[07:26]     agent | {"number":1,"url":"https://git.stub.test/acme/widgets/pull/1"}
[07:26]   the agent's environment, ASSISTANT_*/GH_*/GITHUB_* names only: ["ASSISTANT_GITHUB_HOST","ASSISTANT_REPO_ROOT","ASSISTANT_RUN_CHANNEL","ASSISTANT_RUN_KEY"]
[07:26]   the stand-in's pull request record: {"repo":"acme/widgets","number":1,"title":"Proof: the stub agent edits PROOF.md","head":"dispatch/task-359b8667","base":"main","draft":false,"author":"alice-gh","via":"user"}
[07:26]   (12 answers read in this phase; 25 secrets the stand-in has issued so far; answers holding one: 0)
[07:26] the stand-in's log, after alice's run: 16 requests
[07:26]   stub| POST /app/installations/102/access_tokens narrowed to acme/widgets, {"metadata":"read","contents":"write","pull_requests":"write"}: app -> 201
[07:26]   stub| POST /app/installations/102/access_tokens narrowed to acme/widgets, {"metadata":"read","contents":"read"}: app -> 201
[07:26]   stub| git fetch acme/widgets: installation:81dbe829 -> 200
[07:26]   stub| git fetch acme/widgets: installation:81dbe829 -> 200
[07:26]   stub| git push acme/widgets: none -> 401
[07:26]   stub| POST /app/installations/102/access_tokens narrowed to acme/widgets, {"metadata":"read","contents":"write","pull_requests":"write"}: app -> 201
[07:26]   stub| git push acme/widgets: installation:2775f109 -> 200
[07:26]   stub| git push acme/widgets: installation:2775f109 -> 200
[07:26]   stub| git push acme/widgets: none -> 401
[07:26]   stub| POST /app/installations/102/access_tokens narrowed to acme/widgets, {"metadata":"read","contents":"write","pull_requests":"write"}: app -> 201
[07:26]   stub| git push acme/widgets: installation:1e95d299 -> 200
[07:26]   stub| git push acme/widgets: installation:1e95d299 -> 200
[07:26]   stub| POST /app/installations/102/access_tokens narrowed to acme/widgets, {"metadata":"read","contents":"write","pull_requests":"write"}: app -> 201
[07:26]   stub| GET /repos/acme/widgets: installation:55cc2da5 -> 200
[07:26]   stub| POST /login/oauth/access_token (refresh): none as alice-gh -> 200
[07:26]   stub| POST /repos/acme/widgets/pulls pull request by alice-gh through a user token: user:2848dca6 as alice-gh -> 201
[07:26] the run's pushes: installation:2775f109 then installation:2775f109 then installation:1e95d299 then installation:1e95d299: two installation tokens, the second made after the first ran out
[07:26] a replay of the oldest installation token (4fbed15c) against acme/widgets now: ok false, HTTP 401
[07:26] gh api repos/acme/widgets: 1 request(s) with an installation token (installation:55cc2da5), made after the first token ran out
[07:26] the pull request: #1 on acme/widgets, author alice-gh, opened through a user token (user:2848dca6): the person's own, held by the Settings service; no request of the agent's carried it
[07:27] in the stand-in's acme/widgets now: branches dispatch/task-359b8667, * main
[07:27]   stub| fa8ad90 proof: the stub agent works on (Stub agent)
[07:27]   stub| c6336c2 proof: the stub agent edits PROOF.md (Stub agent)
[07:27]   stub| 9774ff9 the first commit (stub)
[07:27] the sweeps now look for 25 secrets and tokens the stand-in has issued
[07:27] PASS 7. alice's run on widgets: a token narrowed to that repository, renewed past its own lifetime, push, gh and the pull request as alice
[07:27] == 8. a run on a repository she can only read, one the app is not on, and a person with no access are refused at reservation, with words
[07:28]   == 8. runs the person may not have, refused at reservation with words that say what to do
[07:28]   dispatch_repo_task {repo gadgets} as alice -> refused: "Your GitHub account cannot push to acme/gadgets. Ask an owner of the repository for write access, then ask again."
[07:29]   dispatch_repo_task {repo open} as alice -> refused: "The GitHub app is not installed on acme/open. Ask an owner of acme to install it (https://git.stub.test/apps/proof-coding-agents/installations/new), then ask again."
[07:29]   dispatch_repo_task {repo widgets} as bob -> refused: "Your GitHub account cannot push to acme/widgets. Ask an owner of the repository for write access, then ask again."
[07:29]   run records before and after the three refusals: 1 and 1 (nothing was reserved)
[07:30]   dispatch_repo_task {repo gadgets} as bob (who can push to it) -> started: {"identifier":"task-728b060b","repo":"gadgets","branch":"task-728b060b","worktree":"/srv/assistant/home/.local/state/agent-pickup/worktrees/gadgets/task-728b060b","runId":"run_17934f148db7","harness":
[08:02]   the stand-in's pull requests: acme/widgets#1 by alice-gh (user); acme/gadgets#1 by bob-gh (user)
[08:02]   (18 answers read in this phase; 34 secrets the stand-in has issued so far; answers holding one: 0)
[08:02] the stand-in's log, after the refused runs and bob's run: 19 requests
[08:02]   stub| git push acme/widgets: expired:4fbed15c -> 401
[08:02]   stub| POST /app/installations/102/access_tokens narrowed to acme/gadgets, {"metadata":"read","contents":"write","pull_requests":"write"}: app -> 201
[08:02]   stub| POST /app/installations/102/access_tokens narrowed to acme/gadgets, {"metadata":"read","contents":"read"}: app -> 201
[08:02]   stub| git fetch acme/gadgets: installation:011b2e7d -> 200
[08:02]   stub| git fetch acme/gadgets: installation:011b2e7d -> 200
[08:02]   stub| git push acme/gadgets: none -> 401
[08:02]   stub| POST /app/installations/102/access_tokens narrowed to acme/gadgets, {"metadata":"read","contents":"write","pull_requests":"write"}: app -> 201
[08:02]   stub| git push acme/gadgets: installation:9e00c5e6 -> 200
[08:02]   stub| git push acme/gadgets: installation:9e00c5e6 -> 200
[08:02]   stub| git push acme/gadgets: none -> 401
[08:02]   stub| POST /login/oauth/access_token (refresh): none as bob-gh -> 200
[08:02]   stub| GET /repos/acme/gadgets: user:8a33096d as bob-gh -> 200
[08:02]   stub| POST /app/installations/102/access_tokens narrowed to acme/gadgets, {"metadata":"read","contents":"write","pull_requests":"write"}: app -> 201
[08:02]   stub| git push acme/gadgets: installation:09bf22f1 -> 200
[08:02]   stub| git push acme/gadgets: installation:09bf22f1 -> 200
[08:02]   stub| POST /app/installations/102/access_tokens narrowed to acme/gadgets, {"metadata":"read","contents":"write","pull_requests":"write"}: app -> 201
[08:02]   stub| GET /repos/acme/gadgets: installation:828ef152 -> 200
[08:02]   stub| POST /login/oauth/access_token (refresh): none as bob-gh -> 200
[08:02]   stub| POST /repos/acme/gadgets/pulls pull request by bob-gh through a user token: user:ef82d272 as bob-gh -> 201
[08:02] pull requests opened in this phase: /repos/acme/gadgets/pulls by bob-gh (user)
[08:02] the sweeps now look for 34 secrets and tokens the stand-in has issued
[08:02] PASS 8. a run on a repository she can only read, one the app is not on, and a person with no access are refused at reservation, with words
[08:02] == 9. alice disconnects: her token is revoked and her next run is refused
[08:03]   == 9. alice disconnects her GitHub
[08:03]   DELETE /v1/github/user (alice) -> 200 {"disconnected":true}
[08:03]   tokens revoked at GitHub: 0 before, 1 after
[08:03]   GET /v1/github -> alice {"state":"not_connected","login":null,"connectedAt":null}, bob {"state":"ok","login":"bob-gh","connectedAt":"2026-11-03T11:49:10.899Z"}
[08:03]   dispatch_repo_task {repo widgets} as alice -> refused: "Your GitHub account is not connected. Connect it in Settings, Account, GitHub, then ask again."
[08:03]   (5 answers read in this phase; 34 secrets the stand-in has issued so far; answers holding one: 0)
[08:04] the stand-in's log, after alice disconnected: 3 requests
[08:04]   stub| DELETE /applications/Iv1.2caff1242b564751/token: wrong -> 204
[08:04]   stub| GET /app: app -> 200
[08:04]   stub| GET /app/installations: app -> 200
[08:04] revocations at GitHub: 1 (DELETE /applications/<client id>/token, authenticated with the app's client credentials)
[08:04] the sweeps now look for 34 secrets and tokens the stand-in has issued
[08:04] PASS 9. alice disconnects: her token is revoked and her next run is refused
[08:04] == 10. no secret and no token of the app or of a person is anywhere it should not be
[08:04] == 6. where the secrets and the tokens are
[08:08] looking for 34 strings: the app's client secret, a line of its private key, and every access, refresh and installation token the stand-in issued
[08:09] collected: docker inspect of 10 containers (the stand-in included), docker logs of each, the watchers' files
[08:09]   docker inspect of every container of the host (the services, the guards, the head, the stand-in):
[08:09]        0  Path, Args, Cmd, Entrypoint, labels and binds of 10 containers
[08:09]        0  Env of those 10 containers (none holds it)
[08:09]   the agent containers of the runs (inspected and logged by a watcher while they ran; each is removed when its run ends):
[08:09]     task-359b8667-f56cb8: ASSISTANT_*/GH_* in Env: [ASSISTANT_GITHUB_HOST, ASSISTANT_RUN_CHANNEL, ASSISTANT_RUN_KEY]; a secret or token is in Env of: []; Path/Args/Cmd/Entrypoint/labels/binds: 0; logs (9506 bytes): 0
[08:09]     task-728b060b-bea6c1: ASSISTANT_*/GH_* in Env: [ASSISTANT_GITHUB_HOST, ASSISTANT_RUN_CHANNEL, ASSISTANT_RUN_KEY]; a secret or token is in Env of: []; Path/Args/Cmd/Entrypoint/labels/binds: 0; logs (9469 bytes): 0
[08:09]        0  agent containers whose Env holds a secret or a token (2 inspected)
[08:09]   docker logs:
[08:09]        0  docker logs of 10 containers (assistant-dispatch=0, assistant-settings=0)
[08:09]        0  docker logs of the 2 agent containers
[08:09]   ps argv inside the containers, read from /proc as fast as a shell loop goes, from before the first clone to the last run (each distinct line once):
[08:09]        0  dispatch: 15415 passes over the process table, 43 distinct argv lines, 9 of git, 2 of `docker run`   (lines holding the token)
[08:09]           git argv: git … clone --quiet --no-recurse-submodules -- https://git.stub.test/acme/widgets <projects>/.widgets.cloning-27
[08:09]           git argv: git … clone --quiet --no-recurse-submodules -- https://git.stub.test/acme/gadgets <projects>/.gadgets.cloning-27
[08:09]           git argv: git … clone --quiet --no-recurse-submodules -- https://git.stub.test/acme/open <projects>/.open.cloning-27
[08:09]           git argv: /usr/lib/git-core/git index-pack --stdin --fix-thin --keep=fetch-pack 27297 on 15cd7872e149 --check-self-contained-and-connected
[08:09]           git argv: git … fetch origin --quiet --no-recurse-submodules
[08:09]           git argv: git … fetch.recurseSubmodules=false -c core.fsmonitor=false -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.sshCommand= -c core.gitProxy= -c core.pager=cat -c core.attributesFile=/dev/null -c core.untrackedCache=false -c core.editor=true -c core.as
[08:09]           docker run argv: docker run --rm -i --init --name assistant-agent-assistant--task-359b8667-f56cb8 --label com.assistant.agent=true --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp:rw,nosuid,nodev,size=2g --pids-limit 2048 --memory 4g --memory-swap 4g --network assis
[08:09]           docker run argv: docker run --rm -i --init --name assistant-agent-assistant--task-728b060b-bea6c1 --label com.assistant.agent=true --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp:rw,nosuid,nodev,size=2g --pids-limit 2048 --memory 4g --memory-swap 4g --network assis
[08:09]           the environment variables `docker run` was given by name, GH_* among them: none
[08:09]        0  settings: 21144 passes over the process table, 12 distinct argv lines, 3 of git, 0 of `docker run`   (lines holding the token)
[08:09]   the supervisor configuration file of each run (written 0600 for a moment, copied the instant it appeared):
[08:09]           task-359b8667.supervisor: 8342 bytes; container.passEnv, the names that start GH_ or ANTHROPIC: [ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN]
[08:09]           task-728b060b.supervisor: 8340 bytes; container.passEnv, the names that start GH_ or ANTHROPIC: [ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN]
[08:09]        0  supervisor configuration files (2 copied)
[08:09]   in scope of the sweep and of the counts below: 2 run records and 2 run event logs, the audit trail (20 entries, actions: change, github.app.create, github.app.start, github.pull_request, github.run_token, github.user.connect, github.user.disconnect), the credentials directory (19 files), the services' credential copies
[08:09]   files of the install root (the services' state, the tenant and its credentials, the run records, the supervisors' files), swept about once a second while the runs went, and once more at the end:
[08:09]        1  positive control: a file holding the token, made for the purpose, is found by the same sweep   (the sweep is not blind)
[08:09]        0  files of the install root holding one (run records, event logs, supervisor configs, the audit trail, the Settings service's github directory, the vault's files, the tenant's files, the services' state)   (must be 0)
[08:09]           the app's and the people's records, sealed by the vault ("assistant-vault:v1:..."): app.json, users/62bd48f1e39454551a4c4bf191170d0403a912c9.json
[08:09]   the tenant's git history and its working file:
[08:09]        0  git log -p --all of the tenant repository (6 commits, 22445 bytes)
[08:09]        0  tenant.yaml
[08:09]           subjects: Change repositories | Change repositories | Change repositories | install: the first admin is the owner and the inbox delivers to them | proof: only dispatch and Settings, repository host git.stub.test, two roles | install: tenant assistant
[08:09]   none of the 34 secrets and tokens the stand-in issued is in any of these places
[08:10]   GET /v1/github -> 200 (683 bytes)
[08:10]   GET /v1/repos -> 200 (1275 bytes)
[08:10]   GET /v1/history?limit=50 -> 200 (2316 bytes)
[08:10]   GET /v1/audit?limit=200 -> 200 (7652 bytes)
[08:10]   GET /v1/state -> 200 (9388 bytes)
[08:10]   the audit trail's GitHub entries (17): github.app.create, github.app.start, github.pull_request, github.run_token, github.user.connect, github.user.disconnect
[08:10]   (8 answers read in this phase; 34 secrets the stand-in has issued so far; answers holding one: 0)
[08:10] the stand-in's own request log, lines holding one of them: 0 (the stand-in logs a fingerprint, never a token)
[08:11] the sweeps now look for 34 secrets and tokens the stand-in has issued
[08:11] PASS 10. no secret and no token of the app or of a person is anywhere it should not be
```

## The same flow without Docker

`node packages/install/github-proof/host-proof.mjs` runs the real Settings service and dispatch side and the image's credential helper against the same stand-in over loopback HTTP, with installation tokens that live
6 seconds. It does not cover the head, the container, `gh` or the guard (the Docker proof above does). Its output:

```
[00:00] github host proof: the stand-in on http://127.0.0.1:44659 plays git.stub.test; installation tokens live 6 s, a person's access token 45 s (an hour and eight hours on GitHub)
[00:00] the Settings service listens on http://127.0.0.1:39731 (real http.mjs, real vault, real signed identities); the tenant's domain is assistant.homebase.example.com
[00:00] == 1. an administrator makes the app through GitHub's manifest flow
[00:00] POST /v1/github/app/start as a member (alice) -> 403 forbidden
[00:00] POST /v1/github/app/start {host git.stub.test, org acme} -> 200: the form is posted to https://git.stub.test/organizations/acme/settings/apps/new
[00:00]   manifest: name "Proof coding agents", public true, permissions {"contents":"write","pull_requests":"write","metadata":"read"}, events [], webhook none
[00:00]   redirect_url https://assistant.homebase.example.com/api/tenant/github/app/callback; callback_urls ["https://assistant.homebase.example.com/api/tenant/github/user/callback"]; setup_url https://assistant.homebase.example.com/api/tenant/github/installed
[00:00] GitHub redirected the browser to https://assistant.homebase.example.com/api/tenant/github/app/callback with a one-time code and the state (two forms were posted: a first, for a browser that will hold the wrong binding, and a second, for the real one)
[00:00] callback of the first form with another browser's binding -> 400 bad_state
[00:00] the same callback with its own binding afterwards -> 400 bad_state (the first attempt spent the state)
[00:00] GET /v1/github: app null; the stand-in made no app (nothing was converted at GitHub)
[00:00] the second form's callback with its own binding -> 200 {"ok":true,"slug":"proof-coding-agents","returnTo":"repositories"}
[00:00] a replay of that callback -> 400 bad_state
[00:00] GET /v1/github (the administrator) -> app {"state":"ok","name":"Proof coding agents","slug":"proof-coding-agents","installUrl":"https://git.stub.test/apps/proof-coding-agents/installations/new","ownerLogin":"acme","installations":[{"id":102,"account":"acme","type":"Organization","selection":"selected","manageUrl":"https://git.stub.test/organizations/acme/settings/installations/102"}]}
[00:00] <state>/settings/github/app.json: 2673 bytes; the secrets are one sealed blob "assistant-vault:v1:kweyt7..."; keys of the file: version, host, id, slug, name, clientId, ownerLogin, createdAt, secrets
[00:00] the stand-in's log, after the app was made: 5 requests
[00:00]   stub| POST /organizations/acme/settings/apps/new: browser as an-admin -> 302
[00:00]   stub| POST /organizations/acme/settings/apps/new: browser as an-admin -> 302
[00:00]   stub| POST /app-manifests/1ea69d895edc9c453d31/conversions: none -> 201
[00:00]   stub| GET /app: app -> 200
[00:00]   stub| GET /app/installations: app -> 200
[00:00] == 2. two people connect their own GitHub; a state of another person's flow completes nothing
[00:00] alice's address at GitHub: https://git.stub.test/login/oauth/authorize?client_id=<the app's>&redirect_uri=https://assistant.homebase.example.com/api/tenant/github/user/callback&state=<single use>
[00:00] alice's callback completed with bob's binding -> 400 bad_state
[00:00] alice's own binding afterwards -> 400 bad_state (the attempt spent her state)
[00:00] alice starts again and completes -> 200 {"ok":true,"login":"alice-gh","returnTo":"account"}
[00:00] bob completes his own -> 200 {"ok":true,"login":"bob-gh"}
[00:00] GET /v1/github (alice) -> me {"state":"ok","login":"alice-gh","connectedAt":"2026-11-03T10:36:04.671Z"}
[00:00] GET /v1/github (bob) -> me {"state":"ok","login":"bob-gh","connectedAt":"2026-11-03T10:36:04.700Z"}
[00:00] <state>/settings/github/users: 2 files, one per person, each sealed: true
[00:00] == 3. who may use which repository (the app is installed on widgets and gadgets; GitHub says what each person can push to), and the words of a refusal
[00:00] reservation of a run on acme/widgets for alice@example.com: allowed
[00:00] reservation of a run on acme/gadgets for alice@example.com: refused: Your GitHub account cannot push to acme/gadgets. Ask an owner of the repository for write access, then ask again.
[00:00] reservation of a run on acme/open for alice@example.com: refused: The GitHub app is not installed on acme/open. Ask an owner of acme to install it (https://git.stub.test/apps/proof-coding-agents/installations/new), then ask again.
[00:01] reservation of a run on acme/widgets for bob@example.com: refused: Your GitHub account cannot push to acme/widgets. Ask an owner of the repository for write access, then ask again.
[00:01] reservation of a run on acme/gadgets for bob@example.com: allowed
[00:01] the stand-in's log, after the people connected and were asked about: 7 requests
[00:01]   stub| POST /login/oauth/access_token (code): none as alice-gh -> 200
[00:01]   stub| POST /login/oauth/access_token (code): none as bob-gh -> 200
[00:01]   stub| POST /login/oauth/access_token (refresh): none as alice-gh -> 200
[00:01]   stub| POST /login/oauth/access_token (refresh): none as alice-gh -> 200
[00:01]   stub| POST /login/oauth/access_token (refresh): none as alice-gh -> 200
[00:01]   stub| POST /login/oauth/access_token (refresh): none as bob-gh -> 200
[00:01]   stub| POST /login/oauth/access_token (refresh): none as bob-gh -> 200
[00:01] renewals of a person's access token by their refresh token: 5 (it lives 45 s, so it is renewed before its next use)
[00:01] == 4. the repository folder is cloned with a read-only token of the app, narrowed to the repository
[00:01] the clone token: kind installation, narrowed to ["acme/widgets"], permissions {"metadata":"read","contents":"read"}; git clone of acme/widgets: ok
[00:01] a push with the clone token -> refused
[00:01] the clone token for acme/open (the app is not installed there) -> not_installed: The GitHub app is not installed on acme/open. Ask an owner of acme to install it (https://git.stub.test/apps/proof-coding-agents/installations/new), then ask again.
[00:01] == 5. alice's run on widgets: its token runs out while it works, and it still pushes; the pull request is opened as alice
[00:01] the run's start: key 64 hex characters (an HMAC of the run, not the dispatch bearer), host git.stub.test, first token narrowed to ["acme/widgets"] with {"metadata":"read","contents":"write","pull_requests":"write"}
[00:01] GET <channel>/github-token with a wrong key -> 401
[00:01] the agent's environment: ASSISTANT_RUN_CHANNEL, ASSISTANT_RUN_KEY, ASSISTANT_GITHUB_HOST: no token, no secret; its git asks the image's helper (<repo>/deploy/install/git-credential-assistant-github) for a credential each time
[00:01] git push origin HEAD (the first token): ok
[00:01] waiting 9 s while the first installation token runs out (it lives 6 s on the stand-in)
[00:10] git push origin HEAD (after the first token ran out): ok
[00:10] the stand-in's log, after the run's pushes: 4 requests
[00:10]   stub| git push acme/widgets: installation:ced28fca -> 200
[00:10]   stub| git push acme/widgets: installation:ced28fca -> 200
[00:10]   stub| git push acme/widgets: installation:231b3c45 -> 200
[00:10]   stub| git push acme/widgets: installation:231b3c45 -> 200
[00:10] the run's pushes (each is two requests: the advertisement and the pack): installation:ced28fca then installation:231b3c45: two installation tokens, the second made after the first ran out
[00:10] a replay of the run's first installation token (1695dc88) against acme/widgets now -> HTTP 401 (expired)
[00:10] the run's current token against acme/gadgets (the app is installed there too) -> HTTP 404
[00:10] open_pull_request (the agent also passed repo acme/gadgets and head main: not read) -> {"isError":false,"text":"{\"number\":1,\"url\":\"https://git.stub.test/acme/widgets/pull/1\"}"}
[00:10] the stand-in's pull request record: {"repo":"acme/widgets","number":1,"title":"Proof: the stub agent edits PROOF.md","head":"dispatch/task-proof","base":"main","draft":false,"author":"alice-gh","via":"user"}
[00:10] the run's record now carries the pull request: {"number":1,"url":"https://git.stub.test/acme/widgets/pull/1","openedAt":"2026-11-03T10:36:14.635Z"}
[00:10] a run of bob's on gadgets opens its pull request as bob-gh (user token), not as alice
[00:10] the stand-in's log, after the pull requests: 2 requests
[00:10]   stub| POST /repos/acme/widgets/pulls pull request by alice-gh through a user token: user:9925cb5a as alice-gh -> 201
[00:10]   stub| POST /repos/acme/gadgets/pulls pull request by bob-gh through a user token: user:8b2a1805 as bob-gh -> 201
[00:10] == 6. the key is useless once the run ends; a person disconnects
[00:10] GET <channel>/github-token with the run's own key after the run finished -> 410
[00:10] DELETE /v1/github/user (alice) -> 200 {"disconnected":true}; tokens revoked at GitHub: 1
[00:10] reservation of a run on widgets for alice after she disconnected: refused: Your GitHub account is not connected. Connect it in Settings, Account, GitHub, then ask again.
[00:10] == 7. where the secrets and the tokens are
[00:10] looking for 26 strings the stand-in issued: the app's client secret and a line of its private key, every access, refresh and installation token
[00:10]      1  positive control: a string holding one of them (the count is not blind)
[00:10]      0  the Settings service's github directory (the sealed records)
[00:10]      0  the audit trail
[00:10]      0  the tenant's git history and file
[00:10]      0  the Settings jobs
[00:10]      0  every answer of the Settings service seen by this proof (22)
[00:10]      0  the dispatch side's run records
[00:10]      0  the agent's environment
[00:10]      0  the agent's worktree (.git and files)
[00:10]      0  the clone of the repository folder
[00:10]      0  the stand-in's own request log
[00:10] none of the 26 secrets and tokens is in any of those places (the installation token a run holds is in the answer of its channel's route and in git's own memory, by design, and nowhere else)
[00:10] RESULT: PASSED after 00:10
```
