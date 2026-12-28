# The LibreChat fork

`apps/librechat` is [LibreChat](https://github.com/danny-avila/LibreChat) (MIT, `danny-avila/LibreChat`) with Vera's changes on top, kept as plain files of this repository. It is the head: the web app people chat in, with the Settings area, the browser panel, the approval cards and the other pages described in `docs/develop/head/`. The fork's code, its CI, its image build and the config that drives it are one checkout and one pull request, and taking in an upstream release or a single upstream fix is one command plus the conflict resolution (`deploy/fork/sync.mjs`). The repository carries none of upstream's history: the release the fork is on is recorded in `deploy/fork/upstream.json` ("Taking in upstream").

The trunk is `main`, like everything else in the repository. A change to the fork is a commit under `apps/librechat/` that lands through a pull request with the change that needs it. There is no patch stack, no commit ceiling and no trailer, and the fork is a directory, not a submodule.

## How the fork lives in this repository

- **The files are a plain directory** outside the pnpm workspace: the fork has its own npm lockfile and build (`apps/librechat/package-lock.json`, `npm ci` inside it).
- **The base of every merge is a record, not history.** A three-way merge needs the tree the fork started from. `deploy/fork/upstream.json` holds the release the fork is on (`repo`, `tag`, `commit` and the git `tree` of that tag), and `sync.mjs` rebuilds the base from it each time it runs ("Taking in upstream"). Nothing depends on how a sync pull request lands in the history, so it may be squash-merged.
- **The files are what the build and the tests use, no more.** `deploy/fork/dropped-paths.txt` lists what this repository does not carry of upstream's tree: its own GitHub workflows, repository and editor setup, its other ways of deploying itself (compose files, Helm chart, collector config), its other Playwright projects and the specs that only test those. `sync.mjs` leaves them out of the base and of the release it merges, so a change upstream makes to one never arrives and never conflicts. A path a kept build step, test or script reads does not belong in the list: add it only together with its readers. `apps/librechat/Dockerfile` is upstream's, byte for byte; what the image needs beyond it is the overlay (`deploy/overlay/`) and the checks of `deploy/fork/base-image.mjs`, which fails when `/app/client/dist/assets` is empty.
- **Only the head's code lives in the directory.** Configuration, secrets, prompts and compose files stay in the rest of the repository (`deploy/compose/`, `src/render/sync-agents.mjs`, the env file outside git) or in the tenants repository. That keeps the directory safe to merge into and to extract a patch from without checking what else is in the tree.

| Where | Holds |
| -- | -- |
| `main` | everything, the fork included; changes land by pull request |
| `sync/<tag>`, `sync/pick-<sha7>` | made by `deploy/fork/sync.mjs` off `origin/main` to take in an upstream release or fix; lands by pull request, then deleted |
| `pr/<topic>` | a change worth contributing upstream, in a clone of the public fork, never in this repository ("Contributing upstream") |

A merge conflicts where the fork edited upstream's own lines, so keeping the diff small is worth real effort: prefer a new file under `tenant/` plus one line of wiring in an upstream file over a rewrite of an upstream file. Every line of the fork in an upstream file carries a `TENANT-ONLY` comment, so a patch for upstream can be checked for leftovers (`git grep TENANT-ONLY`). The pages of `docs/develop/head/` end their features with "A merge of upstream must keep" lists naming the lines a merge must not lose.

## Continuous integration

`.github/workflows/ci.yml` runs on GitHub-hosted `ubuntu-latest` runners: a fresh VM per job, so no job reads another's leftovers and none takes a lock. A pull request and a push to `main` run at most three jobs and `ci`; everything slower runs at night (`.github/workflows/nightly.yml`). The only required context is `ci`, which requires every job that ran for the event to have succeeded. A release does not wait for any suite: `release.yml` builds and publishes it on a `v*` tag, and the nightly's `install` lane proves an install from the registry.

| Job | What |
| -- | -- |
| `check` | the secret scan (a pinned gitleaks over the tree and the commits the PR adds), the kit's copy and the PR's title and body (`pr_lint.py`), the example tenant, syntax and locale parity, and the whole host suite (`pnpm test`); a draft stops after the first two |
| `fork` | when `apps/librechat` or `src/tenant` changed: ESLint on the changed files, the type-check of every workspace, the specs that hold the head and the services to the same rules on people, owners and roles, and jest in each of the seven workspaces on the specs `--changedSince` relates to the change (`api`, `client`, `packages/api`, `packages/chat`, `packages/client`, `packages/data-provider`, `packages/data-schemas`), plus the specs that read the sources as text and so are related to no change (the step of that name in `ci.yml`: add a new one there) |
| `e2e` | when `apps/librechat` changed: the smoke specs (`SMOKE_SPECS` in `ci.yml`: the app opens, sign-in, a chat turn, an approval card, Settings) and the mock e2e specs the change edited, against a throwaway head (below) |

A draft pull request runs the first two steps of `check` and nothing else; marking it ready runs the rest. A PR run is cancelled by the next push to the same PR; a push to main or a manual run is never cancelled and does not wait for the run before it (its concurrency group is its run id). Keep the smoke list short: a spec joins it when a night found what a pull request should have caught, not before.

`nightly.yml` runs at 01:17 UTC, on a manual run (`gh workflow run nightly.yml`) and, every lane but `install`, on a release tag: a release is installed when that run is green, and what the tag's run finds red is fixed in the next one. The list of lanes at the top of the file switches each one `on` or `off`: `fork-lint` (ESLint over the whole fork), `fork-jest` (every spec of the seven workspaces, upstream's included, the three big ones split with `--shard`), `e2e` (the whole mock suite in eight Playwright shards), `image` (the fork's base image built from `apps/librechat`, `deploy/fork/base-image.mjs`, then `boot` of both fixture tenants and the `det` scenarios, in one job because the image is 4.4 GB), `install` (the install proof from the registry, with the newest release, or the one the repository variable `NIGHTLY_INSTALL_RELEASE` names), `update` (the update proof from the newest published release to the commit under test: data of two people made before, a broken release, the way back and the update again, with the same records, owners and sealed values after each and a schedule reaching its connector; about an hour, so a manual run on a branch leaves it out unless it names it, `gh workflow run nightly.yml --ref <branch> -f lanes=update`), `erase` (the erasure of a person, proved on an installation built from the night's commit: `deploy/install/erase-proof.sh`, `docs/administer/multi-user.md`), `runner` (the contract lane of the pinned omp) and `desktop` (the desktop image built and run under its confinement, `docs/develop/servers/desktop-container.md`). The last job, `report`, runs `deploy/ci/nightly-report.mjs`: it reads the jest and Playwright result files, and when the night failed it opens a GitHub issue labelled `nightly` that names each failing test (or adds a comment to the one that is open) and fails the run. The nightly e2e lets a test that passed only on a retry stay green for that night (`E2E_ALLOW_RETRIED_PASS`); each night uploads its retried passes as the artifact `nightly-retried`, and a test that passed only on a retry on three of the last fourteen scheduled nights fails the night.

The fork repo's own workflows (`build`, `test`, `ci`, and the weekly `merge-probe`) are retired: `build` is the nightly `image` lane, `test` is its `fork-jest`, and nothing probes upstream for a new release (watch the releases of
`danny-avila/LibreChat` on GitHub, or run `deploy/fork/sync.mjs`, which names the newest one); the pins of every other tool are bumped by hand with `deploy/pins/bump.mjs`, `docs/develop/pins.md`, "Pins". Dependabot (`.github/dependabot.yml`) opens one grouped weekly pull request for the workflow actions and one for the root lockfile; `apps/librechat` follows upstream's releases instead.

### Rules the specs follow

The fork's specs run on a loaded machine beside other jobs, so these rules bound them:

- **The gate runs the workspaces one after the other, each with 4 workers** (`--maxWorkers=4`), not the number `config/jest.workers.cjs` picks from the core count. A worker holds about 1 GB (an api worker's heap can pass 3 GB), and a machine running the e2e stack beside the gate times specs out when more workers share it. A worker is replaced once its idle heap passes 1 GB (`--workerIdleMemoryLimit`), so one heavy file (`importBatchBuilder.spec.js`) cannot run the next out of heap.
- **Coverage is off.** The gate passes `--coverage=false`: nothing reads the report, and it adds minutes to the largest workspaces.
- **The DOCX cases of `libreoffice.spec.ts` need Writer, not only a binary on `PATH`.** A host with LibreOffice's core and Impress but no `libreoffice-writer` converts a PPTX, and a DOCX exits 0 with no PDF. The spec skips the DOCX cases when Writer's library is not next to the binary.
- **No spec mocks a module with `{ virtual: true }`.** Jest keeps one resolver per worker, shared by every spec file the worker runs, and it caches a mock's id by (requiring file, module name). A virtual mock's id is the bare name, the id of the same module mocked any other way is its resolved path, so which spec of a worker asks first decides whether a later spec's mock of that module fires. The mock misses with no error, and the spec fails on a cold cache and passes alone.
- **A `beforeAll` that boots the server or a route tree passes `BOOT_TIMEOUT_MS`** (`api/test/bootTimeout.js`, 120 s) as its timeout, and requires the heavy module in the hook rather than in the first test. `require('~/server')` takes tens of seconds on a cold transform cache against the 30 s every hook gets; tests keep 30 s.
- **An in-memory Mongo that lost its port starts again.** `mongodb-memory-server` picks a free port, closes it and only then starts `mongod` on it, so another worker can take it in between. In a spec the package is `config/jest.mongoMemoryServer.cjs` (`moduleNameMapper` of `api`, `packages/api` and `packages/data-schemas`), which starts such a server again on another port. The binary itself is fetched once before the workers start (`config/jest.globalSetup.mongo.cjs`): a hosted runner's cache is empty, and workers that download it together fail on its lock file.
- **A client spec's budgets are a ceiling on a hang, not a measure of speed.** Every workspace gives a test 15 to 30 s (`testTimeout`); the client's `waitFor` and `findBy*` wait 5 s (`configure` in `client/test/setupTests.js`) and its tests 30 s (`client/jest.config.cjs`). A spec's first render, or the first load of a lazily imported module (`rehype.ts` loads KaTeX and highlight.js on first need), costs seconds on a cold cache. A spec that would fail still fails, after a 5 s wait; one that passes waits no longer.

### The mock e2e suite

`apps/librechat/e2e/specs/mock` is upstream's Playwright suite: the head started in-process by `e2e/setup/start-server.js`, a fake model injected through `LIBRECHAT_TEST_RUN_HOOK`, an in-memory Mongo (`mongodb-memory-server`, its binary under `~/.cache/mongodb-binaries`), a Chromium, and fixture servers for MCP, activity labels, code and RAG. Nothing in it reaches a provider. Run it the way the `e2e` job does:

```
cd apps/librechat && npm ci && npm run e2e:prepare
E2E_BASE_URL=http://localhost:3394 E2E_MCP_HTTP_PORT=18965 E2E_MCP_DYNAMIC_PORT=18966 E2E_MCP_OAUTH_PORT=18967 \
E2E_CODE_API_PORT=18990 E2E_RAG_API_PORT=18991 E2E_MANAGEMENT_OIDC_PORT=18992 E2E_LABEL_PORT=19089 E2E_ASSISTANTS_PORT=19090 \
  npx playwright test --config=e2e/playwright.config.mock.ts
```

- **The ports are all overridable** (`playwright.config.mock.ts` writes the overrides into the generated `librechat.e2e.yaml`; the defaults are 3080 and 8765 to 8792, which a developer's own head also uses). Only one run per set of ports at a time, and one worker: the specs share one signed-in user and one head. That user's session and refresh token last six hours (`e2e/setup/env.ts`), so a long run whose specs retry does not meet the login page.
- **Chromium fails a page's requests with `ERR_NETWORK_CHANGED` when the host's network changes, and the suite cannot be isolated from it.** Any address or link change on any host interface aborts what the browser has in flight, and Chromium has no switch to ignore it. A machine with many Docker bridges changes them often. So `getAccessToken` asks again, up to twice, when the page was aborted under it; a spec that evaluates in the page right after `goto` is exposed the same way and can do the same.
- **The head's own paths are pointed away from the container.** `TENANT_PUSH_DIR` goes to `e2e/.generated/tenant-push` (its default, `/app/tenant-push`, cannot be written outside the image). The config creates the directory, because the presence heartbeat does not and every chat load would answer 500 until something created it.
- **The specs run in file order against one signed-in user and one database.** What a spec leaves behind is what the next one meets. A spec that makes a list entry (a bookmark, a prompt, a project) removes it when it ends, and a spec that asserts a list is empty clears it first.
- **A run that has to be caught mid-way is held, not raced.** A hold is a promise the spec resolves on the fake code API (`fake-code-server.js`): the spec releases it with `POST /__debug/release/<label>`, and an unreleased hold lets go by itself after 90 s. A label starting with `hold-` keeps the run open at a point the spec chooses. `highlight-throttle` holds the code call itself (`E2E_HOLD_EXEC` in the command), and `activity-thought` holds the slow-think run once the thought is complete (`holdAfterThought` in `fake-model.js`, which waits on `GET /__debug/wait/<label>`).
- **A settled activity phase is folded.** When the run's phase label lands, the transcript under it collapses under one header and its body is unmounted after the transition, so a spec reads the end state by opening the fold (`activity-prose`). Reading it at the instant the stream closes is racy on a busy runner.
- **Agents are set up the way the head does it.** The head's sidebar has no Agent Builder for a person unless the installation sets `access.agents: personal` (`sections` in `/api/config`), so a spec that needs an agent as the chat's voice creates it through the API and starts the chat on it with `selectAgentVoice` (`agents.helpers.ts`): `/c/new?endpoint=agents&agent_id=<id>`, the two fields a tenant's `modelSpecs` preset carries for a voice. The specs that test the builder itself (`agents`, `agent-skills`, `agent-handoffs`, `mcp` and the builder scenarios) run on a head with `access.agents: personal`: the config sets `TENANT_ACCESS` to the e2e user with that value and the voice picker on.
- **Approvals are decided in the composer's review** (`docs/develop/head/approvals.md`).
- **The suite follows the head's behaviour, not upstream's.** A spec that asserted something the head removed or decided otherwise was rewritten to the head's rule, not skipped: a voice's description and `conversation_starters` are not drawn on the new chat screen; every new chat starts on the soft default, also on a cold load and right after a voice was picked in the chat before (the picker's label follows the conversation after a debounce, so a spec waits for the soft default's label, `soft-default`); the composer is inset by the form's `px-5` on a phone (`ChatForm.tsx`); the approval card shows the head's own sentence for an MCP write (`approvalWording`), not the `reason` of the yaml; a call a person decided carries a one-line `[Approved in chat]` note in its output and a no is shown to the person in their words (`You answered no...`); a plain daily cron is shown as "Runs daily at..."; a skill the e2e user wrote is theirs on every agent, so an allowlist negative (`agent-skills`) uses a deployment skill nobody selects (`e2e-deployment-unselected`), never the user's own (`docs/administer/multi-user.md`).
- **A whole run is about 500 specs** in one stack; `CI` makes Playwright retry a failed spec twice.

## Contributing upstream

A pull request cannot come from a private non-fork repo, so the first time something is worth
contributing, work in a clone of the public fork, never in this repo:

```bash
gh repo fork danny-avila/LibreChat --clone --remote-name publish   # a public fork, in its own directory
cd LibreChat && git switch -c pr/<topic> upstream/main
# the change, written for upstream, as a patch of this repo with the directory stripped:
git -C <this repo> format-patch --relative=apps/librechat --stdout <commit> | git am
git push publish pr/<topic> && gh pr create -R danny-avila/LibreChat --head <owner>:pr/<topic>
```

Read the diff once before pushing: a public push cannot be taken back, and nothing tenant-specific
(`tenant/` paths, anything that names a tenant) belongs in it.

## Taking in upstream

This repo holds none of upstream's history, so a merge is given its base from a record.
`deploy/fork/upstream.json` says which release the fork is on:

```json
{ "repo": "danny-avila/LibreChat", "tag": "v0.8.9", "commit": "d4e85d2205...", "tree": "21c3da8407..." }
```

`tree` is the git tree of that tag, the base of the next merge. `deploy/fork/sync.mjs`, run from a worktree of this repo
(it switches branches and rewrites files under `apps/librechat`, so never from the checkout the live services run from), merges a release or takes
single upstream commits into **a fresh branch off `origin/main`**. It refuses a checkout with uncommitted changes to tracked files, never touches `main` and never pushes.

```bash
node deploy/fork/sync.mjs                    # the newest v* tag upstream has (a final sorts after its -rc), into sync/<tag>
node deploy/fork/sync.mjs v0.8.10            # one named tag
node deploy/fork/sync.mjs pick <full sha>... # single upstream commits, each its own commit here, into sync/pick-<sha7>
```

For a release it fetches the recorded tag and the new one (shallow, into a scratch repository: this repo never becomes shallow and takes in only the two trees),
**refuses when the recorded tag no longer has the recorded tree** (upstream moved it, or the record is wrong: merging against another base would revert the fork's
changes), puts both trees under `apps/librechat/` as two synthetic commits and merges the newer one on a branch whose first commit has the older one as a second parent
(`chore(fork): merge upstream LibreChat <tag>`, message and `upstream.json` rewritten by the same commit). Nothing depends on the ancestry of what lands on `main`, so a sync
PR may be squash-merged: the next run rebuilds the base from the record. `pick` does the same with one commit and its parent, takes the commit's message with a
`(cherry picked from upstream commit <sha>)` line, skips what changes nothing here and leaves the record alone; for an upstream PR list its commits first
(`gh pr view <n> -R danny-avila/LibreChat --json commits --jq '.commits[].oid'`). `--repo <path>` names another checkout, `--from <ref>` another starting point,
`--upstream-url` another upstream.

**What is dropped is listed once.** `deploy/fork/dropped-paths.txt` names the paths of upstream's tree this repo does not carry (see "How the fork lives in this repo").
`sync.mjs` removes them from the base and from what it merges, at every sync, so upstream's changes to them neither arrive nor conflict. To drop another path, add it
there and delete it in the same PR, together with whatever of the kept tree reads it (`git grep` for it, `package.json` scripts included).

- **Clean run** (exit 0): the checkout is on the new branch, and the script prints the checks below.
- **Conflicts** (exit 2): the files are listed with a count per kind (`UU`, `DU`, `UD`, `AA`, `UA`) under `apps/librechat/`, and the merge (or the pick, whose message is
  ready for `git commit --no-edit`) is left in progress. Resolve them, `git add` each file, then `git commit`; or give up with `git merge --abort`, `git switch -`,
  `git branch -D sync/...`. `main` is untouched either way. A conflicted hunk answers one question first: does the fork's change still exist upstream? Check the tag's tree
  (`git grep <marker> <tag> -- <file>` in a clone of upstream), not the changelog, and when upstream absorbed it take upstream's side and say so in the commit message.
- **Anything else** (exit 1): refused or failed without a conflict (dirty tree, unknown tag, a moved tag, branch name taken, no committer identity); a merge that fails
  midway puts the checkout back and removes the branch.

`sync.test.mjs` runs the same mechanism on two tiny trees (a clean merge, conflicts, a squash-merged sync followed by another, a moved tag, picks).

**Resolving a large conflict list:**

- Read the list by kind first: `DU` is a file the fork deleted (keep it deleted), `UD` is a file upstream moved or removed that the fork changed (port the fork's change to the new place), `AA` and `UA` are files both sides added.
- When a fork commit and an upstream commit made the same kind of change (a library migration both sides did), re-merge the file with the fork side taken from before that commit (`git revert --no-commit` it in a scratch worktree, then `git merge-file --zdiff3 -p <that file> <base> <theirs>`): almost every conflict of the pair disappears and upstream's version of the shared change stays.
- `git checkout --conflict=zdiff3 -- <file>` shrinks a hunk to its real overlap, which suits a modified line; for two sides that both added a block, use `--conflict=diff3`, because zdiff3 moves the lines the two blocks share (their closing `});`) out of the hunk and taking ours then theirs leaves a stray or missing closer.
- A merge can say "exhaustive rename detection was skipped"; it changes nothing at this size, so do not chase it.
- `npm install --package-lock-only` over upstream's lockfile (after the `package.json` files are resolved) is the lockfile; never merge it by hand.

**Checks before the PR**, in `apps/librechat` on the new branch:

1. `npm ci` when `package-lock.json` changed, then `npm run frontend`: it fails fast, as `docker build` does (upstream's `npm run frontend && ...` chain), but a local failure is cheaper.
2. `npm run test:all`, or the specs of the areas the merge touched.
3. The seams: every "A merge of upstream must keep" bullet in the sections below names the lines a
   merge must not lose, and "The chat package, the host's slots and what a merge must keep" lists the fork's edits to `packages/chat` and `packages/client`; after a merge that touched those files, read them.
4. Build the base ("Building the image" below), boot it, grep a string you changed out of the served
   client chunk.
5. `apps/librechat/eslint-suppressions.json` is upstream's record of the design lint rules' existing violations; fork files that the merge
   brought under those rules are recorded in it with `npm run lint:design:suppress`, and the gate's ESLint step lints with it. Run `prettier --write` on `client/src`, `packages/client/src` and `packages/chat/src` after a merge: the Tailwind class order and the
   line breaks follow the merged config, and ESLint reports each file the CLI would rewrite.

Then push the branch and open a PR into `main`; the PR's own CI runs the cheap gate, the trunk runs
the suite after the merge.

## Advisories the lockfile still carries

`npm audit --package-lock-only` in `apps/librechat` reports these (read 2026-12-23). A finding with no entry here is new: read it before anything else.

**The MongoDB driver (`mongodb` 6.22.0, rated critical), and with it `mongoose` and `@langchain/langgraph-checkpoint-mongodb`**, which are flagged only for depending on it. The fixes are in the driver's 7.8.0 and 7.9.0 alone. Moving the head to driver 7 means Mongoose 9, which is upstream's migration to make: the fork takes it with the upstream release that has it (the owner's call of 2026-12-19, also the text of the dismissed Dependabot alerts).

- [GHSA-qmhq-mh7j-xr7c](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c) (critical): whoever controls the DNS answers can redirect a `mongodb+srv://` connection to their own host. A `mongodb://` address does no SRV lookup. An installation's head only ever gets `mongodb://127.0.0.1:27018`: the render writes `VERA_DB_URI` itself (`src/install/render-compose.mjs`, `mongoAuthLines`). **A head pointed by hand at a `mongodb+srv://` address is exposed.**
- [GHSA-c5cf-gf4q-92vj](https://github.com/advisories/GHSA-c5cf-gf4q-92vj) (moderate): needs an application that passes an OIDC callback to the driver and takes a connection string from someone less trusted. The head does neither.
- The high one, [GHSA-77w5-j825-v4qm](https://github.com/advisories/GHSA-77w5-j825-v4qm), is fixed in the installed 6.22.0. Keep the `mongodb@6` override at `^6.22.0` or above.

**The test server's driver: `mongodb` 7.5.0 under `mongodb-memory-server-core` (critical and high), and with it `mongodb-memory-server`.** A development dependency, in no image's running code: it starts a throwaway `mongod` for the specs and talks to it on `mongodb://127.0.0.1`, so neither the SRV flaw nor [the timeout one](https://github.com/advisories/GHSA-77w5-j825-v4qm) (which needs `timeoutMS`, set nowhere in it) is reached. Do not override it to 7.8 or later: that driver loads `os` with a dynamic `import()`, which jest refuses, and every spec with an in-memory database fails at the handshake ("Missing required sub-document 'driver'"). It moves with a release of `mongodb-memory-server` that runs under jest on a patched driver.

**Moderate and low, none of them high:**

- `rrweb-snapshot`, under `@hyperdx/otel-web-session-recorder` (session replay): the flaw is in rebuilding a recorded page, which a replay viewer does and the head does not. The recorder starts only with `RUM_ENABLED` and `RUM_SESSION_REPLAY_ENABLED`, which nothing the product renders sets. The fix is in the recorder's next major.
- `elliptic`, under `vite-plugin-node-polyfills` (the client's build): no fixed release exists. It reaches the bundle only through an import of `crypto` in client code, and there is none.

## The chat package, the host's slots and what a merge must keep

Upstream no longer keeps the chat in `client/`: the message list and rows, the parts of a turn, the composer with its steering queue and during-run send menu, the subagent thread panel, the approval review and the stream, steering and turn state live in **`packages/chat`** (`@librechat/chat`, built with tsdown, entry points `@librechat/chat` for the framework-free `core/`, `@librechat/chat/react` for state and host contexts, `@librechat/chat/components`). `client/` wires it. The fork's own behaviour is added in two ways, and both have to survive the next merge: as **edits to the package's files** (listed below) and as **the host's slots**, which the app fills so the package never imports the app.

**Builds.** The order is `build:data-provider`, `build:data-schemas`, `build:api`, `build:client-package`, `build:chat`, then the client (`npm run frontend` does all of it). Jest and `tsc` in `client/` resolve `@librechat/chat` through its `dist`, so a change under `packages/chat/src` is invisible to a client spec until `packages/chat` is rebuilt (`npx tsdown` there; never a clean build of `data-provider` without `tsc -p tsconfig.build.json`, which restores its `dist/types`). The package's own specs run with `jest` (`npm run test:packages:chat`), not vitest. A new `@librechat/chat` surface a page loads at boot must stay lazy (`hostSlots.tsx` loads `UnfinishedMessage` lazily because its module carries the markdown renderer, and the boot-bundle guard fails otherwise).

### Where the fork's old client files went

| Old home (`client/src/…`) | Now |
| -- | -- |
| `components/Chat/Messages/{Message*,HoverButtons,Elapsed,MessagesView,PendingTurn,SiblingSwitch,…}`, `Messages/ui/*`, `components/Messages/*` | `packages/chat/src/components/messages/` (`thread/` for the list rows) |
| `components/Chat/Messages/Content/{ToolCall,Parts/*,reveal,…}` | `packages/chat/src/components/parts/` (`ToolCall.tsx`, `ProgressText.tsx`, `Reasoning.tsx`, `WebSearch.tsx`, …); their helpers (`guidance`, `handle`, `intent`, `wakeup`, `preview`, `parseJsonField`) in `src/core/parts/` |
| `components/Chat/Input/{DuringRunSendButton,SendButton,StopButton,SteerMenu,PendingSteerChips,InFlightSteers,Files/*,TokenUsage/*}`, `components/Chat/Steering/*` | `packages/chat/src/components/composer/` (`steering/`, `files/`, `usage/`); the hooks of `hooks/Chat/*` in `src/react/steering/` and `src/react/chat/` |
| `components/Chat/Subagents/*` | `packages/chat/src/components/subagents/` and `src/react/subagents/` |
| `components/Chat/approval/Review.tsx` (the composer's review), its preview helpers | `packages/chat/src/components/approval/Review.tsx`, `src/core/parts/approval.ts`; the app's own `Chat/approval/Review.tsx` is the wrapper that passes the slots |
| `store/usage.ts`, `store/*` of the stream and steering | `packages/chat/src/react/usage.ts`, `src/react/stream/`, `src/react/steering/` |

What stayed in `client/` because it is the fork's own: `ContentParts.tsx`, `Part.tsx`, `ToolCallGroup.tsx`, `ActivityPhaseGroup.tsx`, `ToolApproval.tsx`, `ToolResultCards/*`, `BrowserReturned.tsx` (under `components/Chat/Messages/Content/`), the Agents, BackgroundTasks, BrowserPanel, RightPanel, Asks and Input chips folders, and every tenant page.

### The host slots

Every context below is created by the package and filled by the app; the app's value is registered as the default when its module loads, so a row drawn outside a provider (the shared link, search results, the subagent panel) still reads the app's stores. **A surface that draws message rows imports `~/components/Chat/Messages/hosts` first** (it loads `MessagesHostContext` and `Content/register.tsx`); without it the row has no content renderer and draws nothing.

| App file (`client/src/Providers/…`) | Package host | What the app supplies |
| -- | -- | -- |
| `ChatHostContext.tsx` | `useChatHelpers` services | the pane store, the message cache over the query cache (`createMessageCache`) and the conversation's messages query (the transport is `ChatTransportContext.tsx`) |
| `ComposerHostContext.tsx` | `ComposerHost` | the composer controls' capabilities |
| `FilesHostContext.tsx` | `FilesHost` | the attachment components' capabilities (file delete per scope, …) |
| `MessagePartsHostContext.tsx` | `MessagePartsHost` | Recoil and Jotai stores, the app providers, the OAuth bind callbacks of a tool card |
| `MessagesHostContext.tsx` | `MessagesHost` | clock format, fork request, rich-text copy, auto-scroll preference (`store/autoScroll.ts`, on unless turned off), seen reporting, the message body, wake-up card, step-limit notice, author header, the subagent activity group |
| `SteerHostContext.tsx` | `SteerHost` | the steer and queue mutations, receipts, toasts |
| `StreamHostContext.tsx` | `StreamHost` | the resumable stream's handlers, cache and transport |
| `SubagentsHostContext.tsx` | `SubagentsHost` | the steer renderer, the jump-to-latest fade, task-scoped reads, the agents map |
| `hostSlots.tsx` | render props of `ToolCall` and `MessageRow` | `AppToolIcon` (a connector's logo, else the kind's glyph), `AppToolResultCards` (the structured card and the browser session cards of one call, unless a group already hoisted them), `RootVoiceWorkingRow`, `renderBrowserReturned`, `renderUnfinishedNotice` |
| `components/Chat/Messages/ui/WorkingRowSlot.tsx` | `react/workingRow.tsx` | where the root voice's working row draws the elapsed reading |

### What a merge must keep in `packages/chat`

Every line of the package the fork changed is either marked `TENANT-ONLY` (grep `TENANT-ONLY packages/chat/src`) or in this list. After a merge that touched one of these files, diff it against the previous tip before accepting upstream's side:

- **Approval review** (`components/approval/Review.tsx`, `react/approval.ts`, `core/parts/approval.ts`): `usePendingToolApproval` returns nothing for an action whose requests a browser card answers (`browserBandIdsFamily`, `isActionOwnedByCards`); `PendingBrowserApprovalNotice` and `showBrowserBand` are the composer's one button that scrolls to the card; `renderPreview`, `titleFor` and `toolName` are the host's words for a request; `KIND_LABELS` is typed over `ApprovalPreview['kind']` (so a kind upstream adds is a type error) and carries `email` and `whatsapp`; **Continue is drawn only once every request has a decision** (a disabled Continue read as a dead control); the browser notice keeps its words on a phone and may wrap them; the panel sits above the composer (`bottom-full`), not at upstream's fixed `bottom-28`, so a composer that wraps never slides under it.
- **Rows and header** (`messages/MessageRow.tsx`, `MessageRender.tsx`, `ContentRender.tsx`, `HoverButtons.tsx`, `useMessageActions.ts`, `MessageTimestamp.tsx`, `labels.ts`, `react/messages/host.tsx`): regenerate once with another voice or model, "make recurring" on a person's own message, the model an answer ran on, the system line of a browser handback, the notice under a turn that stopped short; the toolbar fades in once when an answer streamed under that mount ends; `Elapsed.tsx` draws into the working row's slot when one is on screen; `MessagesView.tsx` takes `isTemporary` (the temporary bar pushes the thread down to `pt-24`).
- **Parts** (`parts/ProgressText.tsx`, `Reveal.tsx`, `ToolCall.tsx`, `WebSearch.tsx`, `Reasoning.tsx`, `Thinking.tsx`, `EmptyText.tsx`, `core/parts/toolLabels.ts`): a settled step's label and timings fade in once, only for a row this mount saw running; `Reveal` is the one enter and leave transition of the thread; the failed-reveal pill uses the warning triangle (`parts/reveal.tsx`); a streaming web search shows up to three favicons, one per domain, or the globe, never both (`WebSearch.tsx`, whose `renderStackedFavicons` prop is gone).
- **Composer** (`composer/DuringRunSendButton.tsx`, `steering/Queue.tsx`, `Receipt.tsx`, `Frame.tsx`, `clearance.ts`): the during-run send is a split button, its primary is "send after this response" (queueing is the default), its chevron offers "add to the running answer", a queued chip shows Edit and Cancel as words and Edit is not in the More menu; the frame is inset by `px-5` at every width.
- **Pane and panel** (`pane/ChatPane.tsx`, `Screen.tsx` with `landingBandClassName`, `subagents/panel.tsx`, `conversation.tsx`): the welcome column scrolls when the window is too short; the subagent panel's header is solid with a hairline and shows the task's prompt as its title, falling back to the agent's name.
- **Formatting** (`core/format.ts`, `messages/time.ts`, `core/usage/format.ts`): every date, number, money and relative time goes through `core/format.ts` (`formatWhen`, `formatAgo`, `formatIn`, `formatDay`, …); the client's `utils/format.guard.spec.ts` fails a file that formats by itself, so a merge that brings a `toLocaleString` or `Intl.*` call in has to reroute it.
- **Wording and plurals:** upstream's strings say "subagent" and "child"; the head says "support agent" (the `agentVocabulary` spec). English plural families need `_one` and `_other` and no bare key (`Translation.spec`); a key that merely ends in `_other` or `_many` and is not a plural is renamed.

### What a merge must keep in `packages/client` and the app

- **One loading language.** `Spinner` is `MarkGlyph` with upstream's `tone` prop (`svgs/Spinner.tsx`, `components/MarkGlyph.tsx`; `Spinner.css` is gone); the keyframe `mark-draw` is in `packages/client/tailwind.preset.cjs`; the boot shell in `client/index.html` draws the same V (same `viewBox` `12 11 40 40`, `animate-mark-draw` on the path, pinned by `loadingSpinner.spec.tsx`). `Skeleton` stays removed, and a skeleton or `animate-spin` upstream adds becomes `Loading` or `InlineMark`.
- **Fork-only components and fields of `packages/client`:** `Button`'s `loading` and variants, `MarkGlyph`, `Select`, `DropdownMenu`, `RadioGroup`, `StatusBadge`, `ScrollFade`, `SendActions`, `ClaudeIcon` and the tenant's `ThemeProvider` and tokens; upstream removed `Select` and `DropdownMenu` and the merge put them back. Likewise the per-server MCP status function, endpoint and type in `data-provider`, and `NavLink`'s badge and group fields.
- **The status glyphs of a tool step:** failed is the warning triangle and rejected the circled x, in `StackedToolIcons.tsx`, `ActivityPhaseGroup.tsx` and the failed-reveal pill.
- **Panels and menus take their corner radius from the theme role** (`rounded-theme-menu-panel`), never `rounded-xl` (`panelRadius.spec`); colours come from `--color-*` tokens in `tokens.css` (`palette.spec`).
- **New chats start on the soft default**, also on a cold load: `ChatRoute.tsx` and `useNewConvo.ts` do not wait for a stored agent.
- **The Settings dialog and the Agents marketplace stay removed** (Settings is the `/settings` route, `PageShell`); the Files side panel is gone from the rail (files are in the composer's "+" palette), as upstream has it. The agent builder is still the fork's: `AgentPanel` under `components/SidePanel/Agents/`, behind `access.agents: personal`.
- **Lint.** `apps/librechat/eslint-suppressions.json` records the design rules' (`shadcn/*`, `design/disabled-recipe`) existing violations per file; the fork's files were recorded in the same file by `npm run lint:design:suppress`. A merge that brings new violations in fork files re-records them the same way; a new file of the fork's own is written clean.

### What a merge must keep for the files in a bucket

Fresh links for a person's own files (`tenantFileLinks.js` and its four call sites in `routes/messages.js`), the avatar guard in `UserController.js`, `?direct=true` refused in `routes/share.js`, and `S3_ENDPOINT_URL` in `cdn/s3.ts` and `s3Config.ts`; the list with the reason for each is the last section of [servers/file-storage.md](servers/file-storage.md), and every line is marked `TENANT-ONLY`.

## More than one deployment

One copy of the fork per owner of the deployment, rendered differently per tenant by the overlay. The owner is whoever hosts and owns the code, which decides where the repository lives and who can read it.

- Your own assistants: this repository. A second deployment of yours (another product, another persona) is a second `tenants/<id>/tenant.yaml`, built from the same `apps/librechat` and told apart only by the overlay's brand render.
- A deployment for a client: their own repository, with its own copy of `apps/librechat` brought in as this repository's is (the tree, `deploy/fork/upstream.json` and `deploy/fork/dropped-paths.txt`, merged with `deploy/fork/sync.mjs`) and its own config. Not a directory here, because a client's code should not sit in your repository, and their upstream bumps happen on their schedule.

## Building the image

The base image is built from the fork with two commands from a checkout of `main` (a worktree is fine, but `docker compose` and the services read the repository path they were started from), followed by the overlay build for a tenant:

```bash
node deploy/fork/base-image.mjs --ensure   # minutes; instant when this source tree was already built
node deploy/overlay/build.mjs --tenant <id>
veractl up --tenant <id>      # node src/cli/bin/veractl.mjs up --tenant <id>
```

`base-image.mjs` runs `docker build` with `apps/librechat` as the context and tags the image twice:

- `vera-librechat:src-<tree12>`, the first twelve characters of `git rev-parse HEAD:apps/librechat`: a name that is a function of the source, which the `boot` and `det` jobs look the base up by;
- `vera-librechat:<base tag>`, when an upstream `v*` tag is reachable from HEAD, which is the name the overlay build and `LIBRECHAT_IMAGE` use.

**The image carries the source it was built from.** `org.opencontainers.image.revision` is the git tree hash of `apps/librechat`: the tree is the content itself, so a commit that changes nothing in the fork changes nothing in the label. The script refuses to build when the working copy differs from `HEAD` under `apps/librechat`, because the label would name a tree the image was not built from. `--ensure` skips the build when an image tagged for this tree already carries it, `--prune` removes `src-*` tags older than a week (4.4 GB each), `--no-release-tag` skips the second tag.

**The base tag is `<upstream-tag>-product.<yyyymmddHHMM>.<tree7>`** (`v0.8.9-product.202610191432.a1b2c3d`). `<upstream-tag>` is the release `deploy/fork/upstream.json` records at `HEAD`; `<yyyymmddHHMM>` is the committer time in UTC of the last commit that changed `apps/librechat` (the source's time, not the build's and not an unrelated commit's, so a rebuild never invents a second name for it); `<tree7>` is the first seven characters of the tree hash, which makes the tag unique and names the exact source. A version sort (`sort -V`) orders tags by release, then by time. Nothing parses a tag back apart, so a rollback is a `docker tag` or an edit of the state's image name. `deploy/fork/base-tag.mjs` is the one derivation (`node deploy/fork/base-tag.mjs [<ref>]` prints it); `deploy/overlay/build.mjs` calls the same function (`docs/develop/overlay.md`), so the base and the overlay agree on the release and the source.

**The nightly `image` lane builds the same image, and `boot`, `det` and `oidc` refuse a base built from another tree** (`tools/ci-boot.mjs`, `assertBaseMatchesSource`): they read `git rev-parse HEAD:apps/librechat`, look up `vera-librechat:src-<tree12>` and compare its revision label with the full hash. A base built for another tree, or by a plain `docker build` with no label, fails with both trees named. Pass `--base <image>` to `ci-boot.mjs`, `run-det.mjs` or `build.mjs` to use a different one; the label check still holds.

**A shallow checkout cannot date the source.** The tag's time is the last commit that changed `apps/librechat`, which a checkout of depth one does not have: the nightly `image` lane tags only `src-<tree12>` (`--no-release-tag`), and `release.yml` checks out the full history before it derives a release tag.

`npm ci` plus `npm run frontend` inside the image take a few minutes and produce an image of about 4.4 GB; the frontend build alone outside the container takes about half a minute. Upstream's `NODE_MAX_OLD_SPACE_SIZE=6144` fits.

**Why the whole artifact and not an overlay.** The API in the image is plain unbundled JavaScript under `/app/api`, so a backend-only change could be a `COPY` on top of a published image with no build step. That stops working the moment a change touches both halves, as the message channel does: mounting a `client/dist` over a published image pairs a client built from one upstream commit with an API from another, and nothing reports the mismatch. One build from one source is the only shape where the two agree. The price is that an upstream bump is `deploy/fork/sync.mjs` plus a build, instead of `docker pull`.

The release workflow publishes the images (`docs/self-host/install.md`); a `--push` overlay build outside it points `--base` at the local name (`docs/develop/overlay.md`).

**This is the base, not what a tenant runs.** `docker compose`'s `LIBRECHAT_IMAGE` points at a second image built on top of the base by `node deploy/overlay/build.mjs --tenant <id>` (`docs/develop/overlay.md`), tagged `vera-librechat:<base tag>-<tenant>.<m>`: the base tag plus the tenant it was stamped for plus a sequence number. Rebuild the base only when `apps/librechat` itself changed; rebuild the overlay for a brand-only change.

**Iterating on the client** without the full build: build the frontend on the host (`npm run frontend`) and bind-mount `client/dist` over the container's copy through a throwaway compose override. Useful while developing, never the deployed shape, and remember that `/app/client/dist/assets` also holds `.br` and `.gz` copies of every asset: those are what the server actually serves, so a hand-edited `.js` there changes nothing.

### Why a release can touch thousands of files

A major upstream release can be a refactor wave: a new workspace (`packages/chat` arrived with hundreds of files), hundreds of new files in `packages/api/src`, new e2e specs, new client components and hooks, and thousands of modified files. The number of files a trial merge reports is upstream's own change, not a path problem (every path lands under `apps/librechat/`), and a release is not cut into smaller merges. To take one anyway: merge the previous release first so the recorded base moves forward, then the new one alone, expecting conflicts in the seams listed on this page rather than in files the fork never touched. A trial is cheap and leaves no trace: add a throwaway worktree (`git worktree add --detach <dir> origin/main`), merge there with `--no-commit`, read `git diff --cached --name-status | cut -c1 | sort | uniq -c`, then `git merge --abort` and remove the worktree.

## The fork is on zod 4

The fork's schemas (`packages/data-provider`, `packages/api`, the agent and skill management routes, the OpenAPI document)
are on zod 4 and `zod-openapi` 6, where upstream's own schemas may still use zod 3 APIs. Three things stay as zod 3 had them, because
a person or a client sees them:

- **The words of a failed field.** `packages/data-provider/src/zodCompat.ts` installs zod's error map once (`z.config`), so
  the registration form and the config errors still read `Required`, `Expected string, received number` and
  `String must contain at least 3 character(s)`; `withoutShadowedIssues` drops the length issue zod 4 also raises for a
  value of the wrong type.
- **An update leaves out what it does not name.** zod 4's `.partial()` writes the default of every field the update leaves
  out, which would reset a role's permissions and switch a schedule back on. `partialWithoutDefaults` (same file) is what the
  role, schedule and OpenID-discovery updates use.
- **The OpenAPI document.** `packages/api/src/openapi/adapter.ts` passes `createDocument` an `override` that drops the
  `additionalProperties: false` zod 4 puts on a response object (a response may gain fields), which also keeps each response
  schema under its own name instead of an `...Output` copy. After a change to a schema, `npm run -w @librechat/api
  openapi:generate` rewrites `openapi/agents.openapi.json`; `openapi:check` fails when it is out of date.

Code that reads a schema's internals follows zod 4's: `_def.type` (`object`, `array`, `record`, `union`) and `element`,
`in`/`out` and a union issue's `errors` in `packages/data-schemas/src/app/resolution.ts`; `z.toJSONSchema` for a tool's
parameters in `api/server/services/start/tools.js`, since `zod-to-json-schema` reads a zod 4 schema as empty (a LangChain
`Tool`'s own schema is still zod 3, which is why that file keeps both).

A merge of upstream must keep: `zodCompat.ts` and its uses, `.issues` where upstream says `.errors`, the `override` in the
adapter and the regenerated document, and the walker in `resolution.ts`. A schema upstream adds with a zod 3 API is
ported in the same merge: `required_error` and `invalid_type_error` (zod 4 has `error`), `ZodIssueCode`, `.errors` on a
`ZodError`, and `.pick()`, `.omit()`, `.partial()`, `.merge()` or an `.extend()` that overwrites a key, on an object that has
a `.refine()`, which zod 4 refuses when the module loads (`.safeExtend()` is the way to extend one).
