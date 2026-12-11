# GitHub connection proof: a Docker-in-Docker server, 2026-11-01 (LOR-781)

The proof ran in a throwaway `docker:dind` container (Docker 29.9.2, 6 GB memory ceiling, no bind mount, removed afterwards with its volumes and the images it was given), under the box's
Docker-in-Docker lock: `deploy/install/github-proof.sh --head-image <the head's base image>`. The product images were built from this branch (`docker build --target services` and
`--target worker`) and streamed in with `docker save | docker load`, together with the head's base image, `mongo:8.0.20` and the head's search image. `install.sh` was copied in and run on
the compose profile (`harness: container`, the standard preset trimmed to the dispatch service and the Settings service, so no memory: Hindsight was not pulled or started). Nothing of the
box's own installation (its containers, volumes, `~/infra`, `~/.local/state`) was started, stopped, changed or removed. The excerpts below are from two complete runs of the same proof, each with six checks, all PASS, about six minutes with a warm image cache: `b1f8656b` (every section but the third) and `d214b92e`
(section 3, run after the fix to the run's own fetch described there and in "Observations", with the checks that fix added to the proof). Three complete runs passed before it with small changes to the evidence lines between them,
and the runs before those found the defects of the proof itself listed at the end.

## What was proven, and how

| Claim | Evidence below |
| --- | --- |
| an administrator connects GitHub once from Settings; the stand-in judges the token, a wrong one is refused with 422 and nothing is saved | "2. Connecting" |
| the dispatch service clones a private repository with that token, no key of its own; Settings shows state ready, access `connection`, the setup command read from the clone, and `canPush` | "2. Connecting" |
| a repo task on it runs in a container of the worker image, pushes its branch through the image's git credential helper and opens a pull request with `gh api`; the stand-in saw both, with the token | "3. A run on the covered repository" |
| the fetch a run makes before it cuts its worktree carries the token too, so the run's branch is cut from a commit pushed after the clone; the proof fails if that fetch reaches the stand-in without the token | "3. A run on the covered repository" |
| a run on a repository that is not in `dispatch.repos`, and a run on a folder that carries a listed name with another origin, are given no `GH_*` variable and cannot push | "4. Runs the connection does not cover" |
| the token is in no `docker inspect` argument, no container log, no run record, supervisor configuration, tenant history, audit trail or answer of a route, and never in a process argument; the places it is by design are named | "4c. Where the token is" |
| a repository offered to one role is listed for that role and for an administrator, not for a person in another role, who is refused a task on it | "5. Who is offered it" |
| disconnecting removes the token file, and the next run on the same repository gets no token | "6. Disconnecting" |

## 0. What is the product and what is a double

The product: the two images, `install.sh`, the Settings service and its routes (`PUT/GET/DELETE /v1/github`, `POST/GET /v1/repos`), the dispatch service (its repository sync, its MCP
endpoint, its supervisor, the agent container it makes through the agents' docker guard), the worker image's git credential helper and `gh`, the tenant's git history and the audit trail.
Everything the steps do goes through a door a person or the head uses: the Settings HTTP API with the bearer the head holds and a signed identity, and the dispatch MCP endpoint with its
bearer and a signed identity.

The doubles, all in `packages/install/github-proof/` and `packages/install/github-proof.mjs`:

- **A stand-in for a GitHub Enterprise server** (`stub-github.mjs`) on `git.stub.test`, HTTPS on 443. It serves git smart HTTP with `git http-backend` for three repositories (`acme/widgets`, private,
  the token may push; `acme/gadgets`, private, read only; `acme/open`, served to anyone) and the REST calls the product makes under `/api/v3`: `GET /user`, `GET /user/repos` (with
  `permissions.push`), `POST /repos/:owner/:name/pulls`. A private repository answers 401 without HTTP Basic credentials whose password is the token, and 401 to a wrong one; a push
  needs the token on any repository. Every request is logged with whether it carried the right token (`none`, `wrong`, `ok`), never the token. Its own auth logic and a real clone, push and
  pull request against it are tested (`stub-github.test.mjs`).
- **A throwaway CA** made by each run (`openssl`, two days, its key deleted after it signed the stand-in's certificate). It is trusted by **an extra layer on the services image and on the worker
  image** (`update-ca-certificates` for git, curl and `gh`, and `ENV NODE_EXTRA_CA_CERTS` for Node). That layer is the proof's double: a real GitHub needs none.
- **The coding agent.** The worker image's Claude Code ACP entry is replaced by `packages/acp-client/fake-agent.fixture.mjs`, which gained an `exec` step: it runs the command with
  `sh -c` in the session's cwd and reports its exit code and trimmed output as a tool call (tested in `packages/acp-client/index.test.mjs`). The script (baked into the image as JSON)
  prints which `GH_*` variables exist, by name; edits `PROOF.md`; commits on the run's branch; runs `git push origin HEAD`; and opens the pull request with
  `gh api -X POST repos/<owner>/<repo>/pulls` (REST: `gh pr create` speaks GraphQL, which the stand-in does not). The same script runs in every run of the proof; what differs is what the product
  gives the container.
- **The model** is nothing: the install names a gateway address nothing listens on. No run needs one.

The stand-in is started after the install is up, on the compose project's `assistant-agents` network with the alias `git.stub.test` (an agent's container resolves it with Docker's own DNS).
The services run with `network_mode: host`, which Docker's DNS does not serve, so the dind's hosts file names it and `assistant-dispatch` and `assistant-settings` were restarted to read it.
The three reach it, each with its own trust store (the proof's own check, before any step):

```
dispatch container -> /api/v3/user without a token: HTTP 401
settings container (Node, NODE_EXTRA_CA_CERTS) -> /api/v3/user without a token: HTTP 401
an agent's container on assistant-agents -> /api/v3/user without a token: HTTP 401
the worker image's git credential helper: assistant-github -rwxr-xr-x 1 root root 883 ... /usr/local/bin/git-credential-assistant-github
```

The token is made by the run (`github_pat_` and 22 + 59 random characters, built at run time: no secret-shaped literal is in any file). It reaches the stand-in and the steps through stdin and a
file of the dind, never through an argument.

## 1. The installation

`install.sh --features standard --skip-up` wrote and rendered it; the tenant file was then trimmed (`tenant-edit.mjs`: memory, self-monitor, watch, pages, artifacts, routine notifications and
escalation off, with the voice's mounts of them), given `dispatch.repoHost: git.stub.test` and two roles that may start a run with Claude Code (`team` with alice@example.test, `others` with
bob@example.test); the second `install.sh` run started it (the head, its database, the two guards, the dispatch, Settings, websearch and reap services) and ended with `doctor` passing:

```
tenant: features on: dispatch, inboxPush, settings; servers: websearch, dispatch; dispatch.repoHost: git.stub.test
tenant roles: team (alice@example.test; dispatch.use; agents claude); others (bob@example.test; dispatch.use; agents claude)
install.sh exited 0 (it runs doctor as its last step and fails when doctor does)
```

## 2. Connecting (steps 1 and 2)

```
GET /v1/github -> 200 {"connected":false,"state":"not_connected","host":"git.stub.test","hosts":["github.com","git.stub.test"],"canConnect":true}
PUT /v1/github {wrong token, host git.stub.test} -> 422 {"error":"GitHub refused the token: it is wrong, expired or revoked","problems":[{"path":"token",...}]}
after the refusal: GET /v1/github says not connected, no token file in the credentials directory, no dispatch.github in the tenant file
PUT /v1/github {token, host git.stub.test} -> 200 {"connected":true,"state":"ok","login":"proof-bot","host":"git.stub.test","access":{"kind":"selected","count":2,"repos":["acme/widgets","acme/gadgets"],"more":false}}
credentials directory: conn_github.secret; tenant dispatch.github: {"credential":"CONN_GITHUB","host":"git.stub.test"}
the vault's file: 182 bytes, mode 600, begins "assistant-vault:v1:"; it holds the token: false
the dispatch service's copy (what it reads to clone and to start a run): 94 bytes, mode 600, uid 1000; it is the connection's token: true
POST /v1/repos {url https://git.stub.test/acme/widgets, roles [team]} -> 201 {"repo":{"name":"widgets",...,"hasKey":false,"roles":["team"]}}
GET /v1/repos -> widgets {"state":"ready","access":"connection","canPush":true,"hasKey":false,"roles":["team"],"setup":{"command":"pnpm install","source":"lockfile"}}
list_repos (as the owner) -> ["widgets"]
```

What the stand-in saw (`stub|` lines of the proof; the typed token was judged four times: the wrong one, then the right one and its reads):

```
api GET /api/v3/user: credentials bearer/wrong -> 401
api GET /api/v3/user: credentials bearer/ok -> 200
api GET /api/v3/user/repos: credentials bearer/ok -> 200
git fetch acme/widgets (GET /acme/widgets/info/refs?service=git-upload-pack): credentials basic/ok -> 200
git fetch acme/widgets (POST /acme/widgets/git-upload-pack): credentials basic/ok -> 200
git fetch acme/widgets (POST /acme/widgets/git-upload-pack): credentials basic/ok -> 200
```

The clone of the private repository sent HTTP Basic with the token on its first request and was served; no request for it went without credentials. The dispatch service's own argv at that
moment (sampled from `/proc`, below) was `git <config> clone --quiet --no-recurse-submodules -- https://git.stub.test/acme/widgets <projects>/.widgets.cloning-28`: the plain address, no token.
The token is sealed in the credentials directory (`assistant-vault:v1:...`) and plain in the one copy the dispatch service reads, as the design says.

## 3. A run on the covered repository (step 3)

```
dispatch_repo_task {repo widgets, harness claude} -> task-2b79786a on branch task-2b79786a
task-2b79786a: state finished, exit 0
  agent | GH variables: GH_ENTERPRISE_TOKEN GH_HOST
  agent | origin: https://git.stub.test/acme/widgets
  agent | branch: dispatch/task-2b79786a
  agent | credential helper: assistant-github
  agent | d84d8b5 proof: the stub agent edits PROOF.md
  agent | git push origin HEAD:
  agent | To https://git.stub.test/acme/widgets
  agent |  * [new branch]      HEAD -> dispatch/task-2b79786a
  agent | gh api POST repos/acme/widgets/pulls:
  agent | {"number":1,"html_url":"https://git.stub.test/acme/widgets/pull/1","title":"Proof: the stub agent edits PROOF.md","state":"open","head":{"ref":"dispatch/task-2b79786a"},"base":{"ref":"main"}}
```

Before the run, the proof pushed a commit (`a78b190`, "a commit made after the sync") to the stand-in's `acme/widgets` main, which the dispatch service had cloned minutes earlier (its next scheduled
fetch is half an hour away). The run was cut from it, and the proof checks that:

```
the commit pushed to the stand-in after the sync: a78b190; the clone's origin/main is now a78b190; the run's branch dispatch/task-4a3d70e7 is at bc1d240
the run's branch contains the newest commit a78b190 (git merge-base --is-ancestor)
```

The stand-in's log for the run (run `d214b92e`):

```
git fetch acme/widgets (GET .../info/refs?service=git-upload-pack): credentials none/none -> 401
git fetch acme/widgets (GET .../info/refs?service=git-upload-pack): credentials basic/ok -> 200
git fetch acme/widgets (POST /acme/widgets/git-upload-pack): credentials basic/ok -> 200
git fetch acme/widgets (POST /acme/widgets/git-upload-pack): credentials basic/ok -> 200
git push acme/widgets (GET .../info/refs?service=git-receive-pack): credentials none/none -> 401
git push acme/widgets (GET .../info/refs?service=git-receive-pack): credentials basic/ok -> 200
git push acme/widgets (POST /acme/widgets/git-receive-pack): credentials basic/ok -> 200
api POST /api/v3/repos/acme/widgets/pulls pull {"number":1,"title":"Proof: the stub agent edits PROOF.md","head":"dispatch/task-4a3d70e7","base":"main"}: credentials token/ok -> 201
the run's fetch of the private repository: none/none -> 401, then basic/ok -> 200 (git asks first, the credential helper answers the challenge; the last one carries the token)
in the stand-in's acme/widgets now: branches dispatch/task-4a3d70e7, * main
  stub| bc1d240 proof: the stub agent edits PROOF.md (Stub agent)
  stub| a78b190 a commit made after the sync (stub)
```

The push had no token in its address or its command line: git asked, the stand-in answered 401, and the image's credential helper answered from `GH_ENTERPRISE_TOKEN` (the second request carries
`basic/ok`). The pull request was opened by `gh` with `GH_HOST` and `GH_ENTERPRISE_TOKEN` from the container's environment (`credentials token/ok`). The fetch before the worktree is the dispatch
service's own, with the token in the environment of that one call; the proof fails if a fetch of the covered repository reaches the stand-in and no authenticated one follows it, or if the run's branch lacks the newest commit.

## 4. Runs the connection does not cover (step 4)

**4a.** `acme/open` is on the stub host and served without the token, and is not in `dispatch.repos` (which holds only `widgets`). It was cloned by hand into the repository folder
(`<root>/home/projects/open`, origin `https://git.stub.test/acme/open`), and a run was started on it:

```
dispatch_repo_task {repo open, harness claude} -> task-e06dab71
  agent | GH variables:
  agent | origin: https://git.stub.test/acme/open
  agent | git push origin HEAD:
  agent | fatal: could not read Username for 'https://git.stub.test': terminal prompts disabled
  agent | gh api POST repos/acme/open/pulls:
  agent | To get started with GitHub CLI, please run:  gh auth login
the agent saw no GH_* variable: []
```

**4b.** `acme/gadgets` was then added through `POST /v1/repos` (no key), after a folder named `gadgets`, whose origin is `https://git.stub.test/acme/open`, had been put in the repository folder by hand. The sync
does not touch a folder it did not make, and says so; the run on it is on a folder that has a listed name and another origin:

```
GET /v1/repos -> gadgets {"state":"failed","access":"connection","error":{"code":"conflict","message":"a folder with this name is already in the repository folder and was not made from Settings, so it is left as it is"}}
dispatch_repo_task {repo gadgets, harness claude} -> task-9fea1d6a
  agent | GH variables:
  agent | origin: https://git.stub.test/acme/open
  agent | fatal: could not read Username for 'https://git.stub.test': terminal prompts disabled
the agent saw no GH_* variable: []
```

The stand-in's view of both runs: the two pushes (`acme/open`) arrived with `credentials none/none` and were answered 401; no pull request was opened (`pull requests opened by those runs: 0`).

**4c. Where the token is.** The exact token string was counted in each place, after the runs and after the disconnect:

```
   0  Path, Args, Cmd, Entrypoint, labels and binds of 9 containers
   0  Env of those 9 containers (none holds it)
  agent containers of the runs, inspected and logged while they ran (each is removed when its run ends):
    task-2b79786a-dd3b8f: GH_* in Env: [GH_ENTERPRISE_TOKEN, GH_HOST]; the token is in Env of: [GH_ENTERPRISE_TOKEN]; Path/Args/Cmd/Entrypoint/labels/binds: 0; logs (6484 bytes): 0
    task-e06dab71-2e7a75: GH_* in Env: []; the token is in Env of: []; Path/Args/Cmd/Entrypoint/labels/binds: 0; logs (95 bytes): 0
    task-9fea1d6a-77ee67: GH_* in Env: []; the token is in Env of: []; ...: 0; logs (6349 bytes): 0
    task-fff824c7-30b260: GH_* in Env: []; the token is in Env of: []; ...: 0; logs (95 bytes): 0
   1  agent containers whose Env holds the token (by design: handed to the container of a run on a covered repository by name, and the engine keeps what a container was started with)
   0  docker logs of 9 containers (assistant-dispatch=0, assistant-settings=0)
   0  docker logs of the 4 agent containers
   0  dispatch: 7689 passes over the process table, 49 distinct argv lines, 8 of git, 4 of `docker run`   (lines holding the token)
   0  settings: 9482 passes over the process table, 20 distinct argv lines, 4 of git, 0 of `docker run`   (lines holding the token)
      the environment variables `docker run` was given by name, GH_* among them: GH_ENTERPRISE_TOKEN, GH_HOST
   0  supervisor configuration files (4 copied the instant each appeared; container.passEnv of the covered run: [ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, GH_ENTERPRISE_TOKEN, GH_HOST]: names, no value)
   1  positive control: a file holding the token, made for the purpose, is found by the same sweep
   1  .../svc/dispatch/credentials/assistant/conn_github.secret (by design: the plain copy the dispatch service reads to clone and to hand a run; gone with the connection)
   0  files of the install root holding it other than that copy (4 run records, 4 run event logs, the audit trail's 8 entries, the credentials directory's 18 files, the services' state, the tenant's files)
   0  git log -p --all of the tenant repository (7 commits, 23367 bytes)
   0  tenant.yaml
   answers of the routes: GET /v1/github, /v1/repos, /v1/history, /v1/audit, /v1/state and the dispatch MCP calls of each step: 0 of the 49 answers read by the steps hold the token, and 0 hold the refused one
   the stand-in's own request log and pull request record: 0 (the stand-in never writes it)
```

So, precisely: the token is in the **Env of the agent container of the one run on a covered repository** (the engine records `-e GH_ENTERPRISE_TOKEN`, which the dispatch service gave by name, with its value from the
`docker` client's environment) and in the **dispatch service's plain credential copy** while the connection exists. It is in no argument of any container or process the proof sampled, in
no log, no record, no history entry, no audit entry and no answer. A run that is not covered has no `GH_*` name in its container's Env or in its supervisor's `passEnv`.

The sweep and the argv sampling are the proof's own code, and each was shown to see: the sweep finds a file made for the purpose (the positive control above; a first version of the watcher used an option
BusyBox's `grep` does not have, found nothing for a whole run and looked like a pass until the control was added), and the argv sampler caught the `git clone` and the `docker run` lines it is meant to.

## 5. Who is offered it (step 5)

`widgets` was added with `roles: [team]`. `list_repos` and `dispatch_repo_task` as a signed identity:

```
list_repos as alice@example.test (role team) -> ["gadgets","open","widgets"]
list_repos as bob@example.test (role others) -> ["gadgets","open"]
list_repos as the owner (an administrator) -> ["gadgets","open","widgets"]
dispatch_repo_task {repo widgets} as bob -> refused: "repo widgets is not one this tenant offers (have: gadgets, open)"
```

(A first attempt had the second role without Claude Code among its agents, and was refused for that reason: `Claude Code is not one of the agents given to this account`. Both roles now hold the agent, so the
refusal above is the repository's.)

## 6. Disconnecting (step 6)

```
before: credentials directory ["conn_github.secret"], the dispatch service's copy ["conn_github.secret"]
DELETE /v1/github -> 200 {"disconnected":true}
after: credentials directory [], the dispatch service's copy []; dispatch.github in the tenant file: null
GET /v1/github -> {"connected":false,"state":"not_connected"}
GET /v1/repos -> widgets {"state":"ready","access":"none","canPush":null}
dispatch_repo_task {repo widgets, harness claude} -> task-fff824c7
  agent | GH variables:
  agent | fatal: could not read Username for 'https://git.stub.test': terminal prompts disabled
the agent saw no GH_* variable: []
the run after the disconnect: pushes attempted 1, none with the token (acme/widgets none -> 401); pull requests 0
```

## Observations

- Found by this proof, fixed, and now checked by it: the first version of the product code fetched `origin` before cutting a worktree without the token (`git fetch acme/widgets ... credentials none/none -> 401` and
  nothing after it, in every run on `widgets`; `packages/harness-local/worker-runner.mjs`, the fetch is tolerated), so a run on a private repository branched from the clone as the sync last left it, up to 30 minutes old.
  The fetch now carries the connection's token in the environment of that call; the log lines above are the result (`none/none -> 401`, then `basic/ok`, with the run's branch containing a commit pushed after the clone).
  After a disconnect the same fetch is refused again (`credentials none/none -> 401`, nothing after it), as it should be.
- The setup command of a repository runs in each fresh worktree: `pnpm install` ran in the run's worktree and rewrote the stand-in's minimal `pnpm-lock.yaml` (`M pnpm-lock.yaml` in the agent's first status). That is a property of the stand-in's lockfile, not of the product.

## What was not proven, and why

- **A real GitHub.** The stand-in answers what the product asks; it is not GitHub. Not exercised: fine-grained token permissions as GitHub enforces them (the stand-in's `permissions.push` is a flag), organisation approval and SSO,
  rate limits, more than 100 repositories (`GET /user/repos` paging past its first page), `gh pr create` (GraphQL), and a TLS certificate from a public CA.
- **The `github.com` branch.** Only the Enterprise branch ran: `GH_ENTERPRISE_TOKEN` and `GH_HOST`, the credential helper's second branch. `GH_TOKEN` for `github.com` is covered by unit tests (`github-connection.test.mjs`, `worker-runner.test.mjs`) and not run here.
- **`harness: local`.** The bubblewrap sandbox and git's environment configuration for it (`gitConfigEnv`) were not run: this proof is the container harness, the compose profile.
- **A real agent.** The script is fixed. Nothing here says what a model does with a token in its environment; the product does not narrow what the token allows (`docs/servers/dispatch.md`), and a fine-grained token is what limits it.
- **The Settings area in a browser.** The proof calls the routes the area talks to (`apps/librechat` is not part of this proof).
- **Memory, the browser, the other services.** Off, so not started. The head is up (it is part of `install.sh`) and its container's `Env` and its files under the install root were searched, but its database (a volume) was not, and no chat was made.
- **The head's role sync.** The two roles were declared in the tenant file, which the dispatch service and Settings read; `assistant sync-roles` was not run, so the head's own role documents do not hold them.
- **Absence between samples.** `ps argv` was sampled about 190 times a second from before the clone to after the last run (7,689 passes in the dispatch container). A process that lives for less than one pass could be missed. The
  environment of a process (`/proc/<pid>/environ`) was not read: the token is in the environment of the one `git` call that clones, by design.
- **Egress.** There is no network policy in this dind (`isolation-proof.sh` is that proof): the stand-in is reached because the proof put it there, and the proof makes no claim about what else could be reached.
- **A token replaced while connected** (`PUT /v1/github` over a connection) and the push flag of a repository the token reads but cannot push to (`acme/gadgets` is read only in the stand-in, but its row ended as a name conflict).

## Defects of the proof itself found on the way (not of the product)

The first run found that the stub agent's files were not readable by the agent's user (the build context's mode survived `COPY`); the second that the step read the agent's output from `run_output`,
which lists a tool call by its title and not its output (it is read from the run's event log); the third that a repeated task text is answered from the dispatch service's receipt (`alreadyDone`), so each run's text carries a nonce;
the fourth that a role with no agent is refused before the repository is looked at (above); and an evidence watcher that read nothing (above). No product code was changed.

## Repeating it

```
deploy/install/github-proof.sh --head-image <the head's base image> [--log <file>]
```

`--keep` leaves the dind running, `--attach <name> --tag <tag> --reuse-images --only <phases>` carries on in one for a single step (phases: `connect,task,controls,roles,disconnect,evidence`).
It needs Docker, `flock` and `openssl`, takes the lock at `~/.cache/tmp/dind.lock` (`ISOLATION_LOCK_FILE` overrides it), and removes the dind, its network, the images it built and its temporary directories at the end,
also when a step fails. It takes about six minutes with a warm image cache (the first run, building every layer, took eight). The unit tests of the doubles are `node --test packages/install/github-proof/*.test.mjs packages/acp-client/index.test.mjs`.
