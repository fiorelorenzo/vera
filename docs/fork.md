# The LibreChat fork: what lives where, and how upstream comes in

`apps/librechat` is LibreChat (MIT, `danny-avila/LibreChat`) with this deployment's changes on
top, kept as plain files of this repo, **with the fork's whole history** (LOR-629). It was a
submodule (LOR-498) of a separate repository, which stays as it is, unarchived, as the
record of what came before; nothing builds from it or pushes to it any more. The point of the
layout is that the fork's code, its CI, its image build and the config that drives it are one
checkout and one pull request, and that taking in an upstream release or a single upstream fix is
one command plus the conflict resolution (`deploy/fork/upstream.mjs`).

There is no `product` branch any more: the trunk is `main`, like everything else in this repo,
and a change to the fork is a commit under `apps/librechat/` landing through a PR with the
change that needs it. The patch stack was retired on 2026-10-19 by the owner's decision (no
commit ceiling, no trailer, no rebase onto each tag), and the submodule on the same day.

## How the fork lives in this repo

- **The files are a plain directory** outside the pnpm workspace: the fork has its own npm
  lockfile and build (`apps/librechat/package-lock.json`, `npm ci` inside it). The workflow files
  upstream ships under `apps/librechat/.github/` are inert, GitHub reads only the repository
  root's, so an upstream merge that adds a workflow needs no "disable it first" step any more.
- **The history is in this repo's history, not squashed.** `deploy/fork/import.mjs` merged the
  fork's `product` with `-s ours --allow-unrelated-histories` and put its tree under the
  directory with `git read-tree --prefix` (what `git subtree add` does without `--squash`). That
  is load-bearing: upstream tags are merged with `git merge -X subtree=apps/librechat <tag>`, and
  that merge needs a real merge base, an upstream commit the fork once merged. A squash import
  would have no merge base, so its first upstream merge would treat every upstream line as new
  and revert the fork's changes. Verified on the real tree before this landed: merging
  `v0.8.8` this way reports the same 13 conflicts as the merge in the fork repo itself, and every
  other file comes out byte-identical to that merge.
- **What it costs.** A fresh bare clone of `main` was 3.0 MB before the import and is 224 MB
  after (the fork's own clone holds 380 MB of packs because it carries every upstream branch; what
  `product` reaches is 222 MB); the working tree adds 77 MB of source (5,497 files, no
  `node_modules`). Every clone and every CI checkout pays the
  history once; a hosted runner pays it on every job.
- **Upstream's tags are not in this repo until you fetch them.** `git fetch upstream --tags`
  (`upstream.mjs` does it) brings the `v*` tags `deploy/fork/base-tag.mjs` names a base image
  after. **This repo never tags a release `v*`**: the names would collide with upstream's.
- **Taking a newer fork tip in** (what `import.mjs` is also for, until the fork repo is fully
  retired): `node deploy/fork/import.mjs` in a worktree on a branch of this repo fetches
  `product` from the old fork repository (`--from <url>`, required) and merges it with `-X
  subtree=apps/librechat`, its merge base being the tip taken last time, so only what the fork
  changed since arrives and this repo's own edits under the directory stay. `--ref <ref>` picks
  another branch or commit than `product`. Run from a checkout where `apps/librechat` is still the
  gitlink it does the first import instead. Exit 2 is a merge conflict left in progress.

| Where | Holds |
| -- | -- |
| `main` | everything, the fork included; changes land by PR |
| `sync/<what>` | made by `deploy/fork/upstream.mjs` off `origin/main` to take in an upstream release or fix; lands by PR, then deleted |
| `pr/<topic>` | a change worth contributing, in a clone of the public fork, never here (below) |

A merge conflicts where the fork edited upstream's own lines, so keeping the diff small is still
worth real effort: prefer a new file under `tenant/` plus one line of wiring in an upstream file
over a rewrite of an upstream file.

## What never goes in the fork directory at all

Configuration, secrets, prompts and compose files stay in the rest of this repo
(`deploy/compose/`, `packages/core/sync-agents.mjs`, the env file outside git) or in the tenants
repo. The directory holds the head's code and nothing else. This is not tidiness: it is what keeps
it safe to merge into and to extract a patch from without checking what else is in the tree.

## Guards

- **`upstream` is fetch-only.** `upstream.mjs` adds it with a bogus push URL
  (`DISABLED-never-push-to-upstream`), so `git push upstream` fails on the URL. Add it by hand the
  same way if you need it before running the script.
- **The fork repo's hooks are gone** (`deploy/fork-hooks/`: `commit-msg` checked nothing,
  `pre-push` guarded the fork's `main` mirror and `pr/*` branches against carrying product
  commits). With no mirror branch and no `pr/*` branch in this repo there is nothing for them to
  guard; the contributing flow below keeps the property that matters, that a public push never
  carries a commit of this repo.

## Continuous integration

`.github/workflows/ci.yml` runs every job on a GitHub-hosted `ubuntu-latest` runner: a fresh VM per job, so no job reads another's leftovers and none takes a lock. A pull request runs every job below except `e2e` (a draft runs `secrets` and `kit` only, until it is marked ready); a push to `main` and a manual run run all of them. The only required context is `ci`. A release does not wait for any suite: `install-images.yml` proves the release it just published by installing it from the registry in a host that starts empty.

| Job | What |
| -- | -- |
| `image` | builds the fork's image from `apps/librechat` (`deploy/fork/base-image.mjs`, about three and a half minutes) and runs `boot` and `det` on it in the same job, because the image is 4.4 GB and handing it to two other jobs (`docker save`, an artifact, `docker load`) costs more than the minute each takes; the Dockerfile still building is proven here, and the image must hold a non-empty `/app/client/dist/assets` (the Dockerfile's frontend step fails the build on its own failure; `base-image.mjs` checks the result from outside) |
| `fork-gate` | in `apps/librechat`: `npm ci`, `npm run build:packages` (which type-checks `packages/*`), ESLint over the whole fork, `npm run typecheck`, and every Jest spec of the seven workspaces (`api`, `client`, `packages/api`, `packages/chat`, `packages/client`, `packages/data-provider`, `packages/data-schemas`), one workspace after the other; on a pull request only the specs jest relates to the files it changed under the fork (`--findRelatedTests`), and nothing when it changed nothing there |
| `check` | syntax, locale parity, the example tenant, and the whole host suite (`pnpm test`) |
| `e2e` | the whole mock Playwright suite (`apps/librechat/e2e/specs/mock`) against a throwaway head (below), in eight shards (`--shard=n/8`), one hosted job each, about 25 minutes of tests per shard; not on a pull request |

`ci` requires every job that ran for the event to have succeeded. A push to main or a manual run is never cancelled and does not wait for the run before it (its concurrency group is its run id); a PR run is cancelled by the next push to the same PR. The fork repo's own workflows
(`build`, `test`, `ci`, and the weekly `merge-probe`) are retired: `build` is `image`, `test` is
the gate's Jest run, the merge probe is `.github/workflows/upstream-probe.yml` (Mondays 06:13 UTC: it
merges the newest upstream `v*` tag into a throwaway branch off `main` with `-X
subtree=apps/librechat` and files or updates one Linear issue saying whether it is clean or which
files conflict; it never pushes; the pins of every other tool are bumped by hand with `deploy/pins/bump.mjs` instead, `docs/install.md`, "Pins", because a fork is taken in by merge and a pin is a value replaced). The repo-level runner of the old fork repository is no longer used
and can be removed there (`sudo ./svc.sh uninstall`, then `gh api -X DELETE
repos/<owner>/librechat/actions/runners/<id>`).

### Specs on a loaded machine

The specs were written against the devbox, which ran the other CI jobs and every agent's tests beside the gate; a hosted runner is a quiet VM of 4 cores, but the rules below still bound the specs. The trunk's full suite
failed on five pushes to main on 2026-10-22, each time in other files, and passed alone (LOR-717). The rules it taught bound the specs the gate runs:

- **The gate runs the workspaces one after the other, each with 4 workers** (`--maxWorkers=4`), not the four per workspace `config/jest.workers.cjs` picks on 8 cores. A worker holds about 1 GB (an api worker's heap can pass 3 GB), and the e2e job's stack
  runs beside the gate on this box: with 6 and 7 workers next to two stacks the load average passed 20 and specs on both sides timed out that pass alone (a client spec of 46 s, a
  `handlers.shutdown` spec, 16 of the first 128 e2e tests). Each worker is also replaced once its idle heap passes 1 GB (`--workerIdleMemoryLimit`),
  because on 2026-10-29 a worker that had run `importBatchBuilder.spec.js` (4 GB) ran out of heap in the next file.
- **Coverage is off, and a workspace has a size.** On a quiet box a
  whole workspace takes: client 9.4 min, api 10.6, packages/api 14.3, data-provider 0.3, data-schemas 4.4, chat 1.0.
  The gate passes `--coverage=false`: nothing reads the report, and
  it cost the client 2.0 of its 11.4 minutes and packages/api 2.7.
- **The DOCX cases of `libreoffice.spec.ts` need Writer, not only a binary on `PATH`.** The devbox has LibreOffice's
  core and Impress but no `libreoffice-writer`: a PPTX converts, a DOCX exits 0 with no PDF. The spec skips the
  DOCX cases when Writer's library is not next to the binary.
- **No spec mocks a module with `{ virtual: true }`.** Jest keeps one resolver per worker, shared by every spec
  file the worker runs, and it caches a mock's id by (requiring file, module name). A virtual mock's id is the bare
  name, the id of the same module mocked any other way is its resolved path, so which spec of a worker asks first
  decides whether a later spec's mock of that module fires. The mock misses with no error: `AuthService`'s CloudFront
  cases and `optionalShareFileAuth` failed their call-count assertions on a cold cache, where the order of the
  files differs, and passed alone. `deploy/fork/spec-mocks.test.mjs` (`pnpm test`) fails on the option.
- **A `beforeAll` that boots the server or a route tree passes `BOOT_TIMEOUT_MS`** (`api/test/bootTimeout.js`, 120 s)
  as its timeout, and requires the heavy module in the hook rather than in the first test. `require('~/server')` took
  34 s with a warm transform cache and 86 s with a cold one on a box at load average 30, against the 30 s every
  hook gets; tests keep 30 s.
- **A client spec's budgets are a ceiling on a hang, not a measure of speed.** Every other workspace already gives a test 15 to 30 s (`testTimeout`); the client was the one on jest's 5 s, and its
  `waitFor` and `findBy*` waited the testing library's 1 s. They now get 30 s (`client/jest.config.cjs`) and 5 s (`configure` in `client/test/setupTests.js`). A spec's first render, or the first load
  of a lazily imported module (`rehype.ts` loads KaTeX and highlight.js on first need), costs seconds on a cold transform cache, and the gate's 738 client specs on 4 workers beside the e2e job
  are that case: PR #478's gate failed three of them on timeouts that pass alone (`OpenAI.spec`, `VariableForm.math.spec`, `Channels.spec`). With `--no-cache` at a load average of 17,
  `OpenAI.spec`'s first test took 6.0 s against 5, `VariableForm.math.spec`'s KaTeX load 1.3 to 1.7 s against 1 (it failed three runs of three on that branch and once on main's tree), and each
  `Channels.spec` test 1.0 to 1.7 s. A spec that would fail still fails, after 5 s a wait; one that passes waits no longer.

### The mock e2e suite (LOR-796)

`apps/librechat/e2e/specs/mock` is upstream's Playwright suite: the head started in-process by `e2e/setup/start-server.js`, a fake model
injected through `LIBRECHAT_TEST_RUN_HOOK`, an in-memory Mongo (`mongodb-memory-server`, its binary under `~/.cache/mongodb-binaries`), a
Chromium, and fixture servers for MCP, activity labels, code and RAG. Nothing in it reaches a provider. Run it the way the `e2e` job does:

```
cd apps/librechat && npm ci && npm run e2e:prepare
E2E_BASE_URL=http://localhost:3394 E2E_MCP_HTTP_PORT=18965 E2E_MCP_DYNAMIC_PORT=18966 E2E_MCP_OAUTH_PORT=18967 \
E2E_CODE_API_PORT=18990 E2E_RAG_API_PORT=18991 E2E_MANAGEMENT_OIDC_PORT=18992 E2E_LABEL_PORT=19089 E2E_ASSISTANTS_PORT=19090 \
  npx playwright test --config=e2e/playwright.config.mock.ts
```

- **The ports are all overridable** (`playwright.config.mock.ts` writes the overrides into the generated `librechat.e2e.yaml`; the defaults are 3080
  and 8765 to 8792, which the owner's live install and a developer's own head also use). The `e2e` job uses the 3394 and 189xx/190xx set above, clear
  of `det` (3093) and the boot jobs. Only one run per set of ports at a time, and one worker: the specs share one signed-in user and one head. That user's session and refresh token last six hours (`e2e/setup/env.ts`): with the hour they had, a long run whose specs retried passed the hour and every spec after it failed on the login page (2026-12-03, 6 of 17 failures). The job's `Run the suite` step runs under `deploy/fork/e2e-run.mjs` (LOR-909, LOR-809), and each of its eight shards (`--shard=n/8`) has a hosted VM of its own, so the ports are the same in every shard. The wrapper tags every process the
  suite starts with its own pid and start time, takes them all down when the job is cancelled or times out and when the suite ends, and ends the suite 20 s after Playwright's summary if its process
  has not (a fixture server once held the step open until the job's timeout). It also takes `--lock <file>` options, for a hand run that must not overlap another on one machine, and `--reap` stops a tagged process whose wrapper no longer exists (a cancelled run once left
  Playwright and a fixture server on port 18965 for eight days, and every later run failed at start): neither is needed on a fresh VM. A hand run on a shared machine takes a lock of its own:
  `node deploy/fork/e2e-run.mjs --lock ~/.cache/tmp/e2e-ports.lock -- npx playwright test ...`.
- **Chromium fails a page's requests with `ERR_NETWORK_CHANGED` when the host's network changes, and the suite cannot be isolated from it here.** Any address or link change on any host interface
  aborts what the browser has in flight, and Chromium has no switch to ignore it (Chromium issue 40175348). This box has some 33 interfaces (a bridge per compose project, a veth per container), and
  the compose projects of `boot` and `det`, other jobs and the owner's containers change them all day. PR #478's run lost `pinned-row-menus` that way: 84 `ERR_NETWORK_CHANGED` failures of the
  page's own scripts while `goto` loaded `/c/new`, the head's stale-asset recovery (`index.html`) reloaded the page and `getAccessToken`'s `page.evaluate` died with "Execution context was destroyed"
  (a hand run with address churn on an interface of the browser's own network failed the same helper with "Failed to fetch"). A private network namespace (`unshare --user --map-root-user --net`) does
  hide the host's interfaces (a 120-script page: 1562 failures with churn, 0 in a nested namespace), but it has a loopback and no route out, and Monaco's loader fetches the artifact editor from a CDN:
  `artifact-edit-refetch` and `displaced-artifact-buffer` failed every attempt in it (no `pasta` or `slirp4netns` to give it the host's route without root). So `getAccessToken` asks again, up to
  twice, when the page was aborted under it; a spec that evaluates in the page right after `goto` is exposed the same way and can do the same.
- **The head's own paths are pointed away from the container.** `TENANT_PUSH_DIR` goes to `e2e/.generated/tenant-push` (its default,
  `/app/tenant-push`, cannot be written outside the image, and the presence and close-request writes failed with a 500 on every chat load). The config creates the directory:
  the presence heartbeat does not, so on a fresh checkout every chat load answered 500 until a close request happened to create it, and the first spec of the run, which fails
  on a console error, failed once in CI and passed on its retry.
- **The specs run in file order against one signed-in user and one database.** What a spec leaves behind is what the next one meets. A spec that makes a list entry (a bookmark, a prompt,
  a project) removes it when it ends, and a spec that asserts a list is empty clears it first. `bookmarks.spec.ts` left two tags, and `empty-prompts-panel` then failed in every
  full run and passed alone.
- **A run that has to be caught mid-way is held, not raced.** A hold is a promise the spec resolves on the fake code API (`fake-code-server.js`): the spec releases it with
  `POST /__debug/release/<label>`, and an unreleased hold lets go by itself after 90 s. A label starting with `hold-` keeps the run open at a point the spec chooses.
  `highlight-throttle` holds the code call itself (`E2E_HOLD_EXEC` in the command): left alone, the whole call lasted under a second, and the code card was rebuilt closed before a spec had
  found it. `activity-thought` holds the slow-think run once the thought is complete (`holdAfterThought` in `fake-model.js`, which waits on `GET /__debug/wait/<label>`), so the live
  header is there to read on a loaded box. The cancellation variant of the highlight spec still races a slower cadence.
- **A settled activity phase is folded.** When the run's phase label lands, the transcript under it, the introduction included, collapses under one header and its body is
  unmounted after the transition, so a spec reads the end state by opening the fold (`activity-prose`). Reading it at the instant the stream closes passed on a quiet runner and
  failed on a busy one.
- **Agents are set up the way the head does it.** The head's sidebar has no Agent Builder for a person unless the installation sets `access.agents:
  personal` (`sections` in `/api/config`, LOR-695), so a spec that needs an agent as the chat's voice creates it through the API and starts the chat on it
  with `selectAgentVoice` (`agents.helpers.ts`): `/c/new?endpoint=agents&agent_id=<id>`, the two fields a tenant's `modelSpecs` preset carries for a voice.
  Never through the builder. The specs that test the builder itself (`agents`, `agent-skills`, `agent-handoffs`, `mcp` and the builder scenarios) run on a
  head with `access.agents: personal`: the config sets `TENANT_ACCESS` to the owner (the e2e user) with that value and the voice picker on.
- **Approvals are decided in the composer's review**, see LOR-581 above.
- **Behaviour the suite follows, not upstream's.** A spec that asserted something the head removed or decided otherwise was rewritten to the head's rule, not
  skipped: a voice's description and `conversation_starters` are not drawn on the new chat screen (LOR-762); every new chat starts on the soft default,
  also on a cold load and right after a voice was picked in the chat before (2026-10-26; the picker's label follows the conversation after a debounce, so a spec waits for the soft default's label and never for the old pick to still be there, `soft-default`); the composer is inset by the form's `px-5` on a phone (`ChatForm.tsx`); the approval card shows the head's own sentence for an MCP write
  (`approvalWording`), not the `reason` of the yaml; a call a person decided carries a one-line `[Approved in chat]` note in its output and a no is
  shown to the person in their words (`You answered no...`); a plain daily cron is shown as "Runs daily at..."; a skill the e2e user wrote is theirs on every
  agent, so an allowlist negative (`agent-skills`) uses a deployment skill nobody selects (`e2e-deployment-unselected`), never the user's own (LOR-708,
  `docs/multi-user.md`).
- **A whole run is about 100 minutes on this box** (about 500 specs, one stack, a box that is shared); `CI` makes Playwright retry a failed spec twice, and the job has 300 minutes.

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

`deploy/fork/upstream.mjs`, run from a worktree of this repo (it switches branches and rewrites
files under `apps/librechat`, so never from the checkout the live services run from), merges an
upstream release or takes one upstream fix into **a fresh branch off `origin/main`**, shifting
upstream's paths under `apps/librechat` with `-X subtree`. It adds the `upstream` remote when it
is missing (fetch-only), refuses a checkout with uncommitted changes to tracked files, never
touches `main` and never pushes.

```bash
node deploy/fork/upstream.mjs release              # the newest v* tag (a final sorts after its -rc), into sync/<tag>
node deploy/fork/upstream.mjs release v0.8.8       # one named tag
node deploy/fork/upstream.mjs pick <full sha>      # one upstream commit, cherry-picked with -x, into sync/<sha7>
node deploy/fork/upstream.mjs pick 17101           # one upstream PR (17101, #17101 or its URL), its own commits, into sync/pr-17101
```

`release` is `git fetch upstream --tags` then `git merge --no-ff -X subtree=apps/librechat <tag>`
(message `chore(upstream): merge <tag>`). `pick` is `git fetch upstream` then `git cherry-pick -x
-X subtree=apps/librechat`, and `-x` is the record of which upstream commit it came from; it takes
several shas, skips the commits already in the branch it starts from, and refuses a merge commit
(take a release instead). A PR is fetched as `pull/<n>/head` and its commits over `upstream/main`
are picked, oldest first; one merged without a squash is already inside `upstream/main` and has to
be picked by sha. `--repo <path>` names another checkout, `--from <ref>` another starting point.

- **Clean run** (exit 0): the checkout is on the new branch, and the script prints the commit
  count and the checks below.
- **Conflicts** (exit 2): the files are listed (under `apps/librechat/`) and the merge or
  cherry-pick is left in progress. Resolve them, `git add` each file, then `git commit` (release)
  or `git cherry-pick --continue` (pick); or give up with `git merge --abort` / `git cherry-pick
  --abort`, `git switch -`, `git branch -D sync/...`. `main` is untouched either way. A conflicted
  hunk answers one question first: does the fork's change still exist upstream? Check the tag's tree
  (`git grep <marker> <tag> -- <file>`), not the changelog, and when upstream absorbed it take
  upstream's side and say so in the commit message.
- **Anything else** (exit 1): refused or failed without a conflict (dirty tree, unknown tag, branch
  name taken, no committer identity, `apps/librechat` still the submodule); a merge that fails
  midway puts the checkout back and removes the branch.

**Resolving a large conflict list** (v0.8.9: 451 files, measured 2026-12-04, LOR-1164):

- Read the list by kind first: `DU` is a file the fork deleted (keep it deleted), `UD` is a file upstream moved or removed that the fork
  changed (port the fork's change to the new place), `AA`/`UA` are files both sides added.
- When a fork commit and an upstream commit made the same kind of change (v0.8.9's zod 4 migration and the fork's), re-merge the file
  with the fork side taken from before that commit (`git revert --no-commit` it in a scratch worktree, then `git merge-file --zdiff3 -p
  <that file> <base> <theirs>`): almost every conflict of the pair disappears and upstream's version of the shared change stays.
- `git checkout --conflict=zdiff3 -- <file>` shrinks a hunk to its real overlap, which suits a modified line; for two sides that both
  added a block, use `--conflict=diff3`, because zdiff3 moves the lines the two blocks share (their closing `});`) out of the hunk and
  taking ours then theirs leaves a stray or missing closer.
- A merge in the CI probe or here can say "exhaustive rename detection was skipped"; it changes nothing at this size, so do not chase it.
- `npm install --package-lock-only` over upstream's lockfile (after the `package.json` files are resolved) is the lockfile; never merge it by hand.

**Checks before the PR**, in `apps/librechat` on the new branch:

1. `npm ci` when `package-lock.json` changed, then `npm run frontend`: it fails fast, and so does
   `docker build` now (its frontend step is `set -e`, AGENTS.md "Traps"), but a local failure is cheaper.
2. `npm run test:all`, or the specs of the areas the merge touched.
3. The seams: every "A merge of upstream must keep" bullet in the sections below names the lines a
   merge must not lose, and "The chat package, the host's slots and what a merge must keep" lists the fork's edits to `packages/chat` and `packages/client`; after a merge that touched those files, read them.
4. After a release merge, `git describe --tags --abbrev=0 --match 'v*'` must print the tag just merged
   (the script warns when it does not); otherwise the image would be named for a release it does not
   contain.
5. Build the base ("Building the image" below), boot it, grep a string you changed out of the served
   client chunk.
6. `apps/librechat/eslint-suppressions.json` is upstream's record of the design lint rules' existing violations; fork files that the merge
   brought under those rules are recorded in it with `npm run lint:design:suppress`, and the gate's ESLint step lints with it. Run `prettier --write` on `client/src`, `packages/client/src` and `packages/chat/src` after a merge: the Tailwind class order and the
   line breaks follow the merged config, and ESLint reports each file the CLI would rewrite.

Then push the branch and open a PR into `main`; the PR's own CI runs the cheap gate, the trunk runs
the suite after the merge. A merge of a release can add workflow files under `apps/librechat/.github/`;
they are inert.

## The chat package, the host's slots and what a merge must keep (v0.8.9, LOR-1164)

From v0.8.9 upstream no longer keeps the chat in `client/`: the message list and rows, the parts of a turn, the composer with its steering queue and during-run send menu, the subagent thread panel, the approval review and the stream, steering and turn state live in **`packages/chat`** (`@librechat/chat`, built with tsdown, entry points `@librechat/chat` for the framework-free `core/`, `@librechat/chat/react` for state and host contexts, `@librechat/chat/components`). `client/` wires it. The fork's own behaviour came across in two ways, and both have to survive the next merge: as **edits to the package's files** (listed below) and as **the host's slots**, which the app fills so the package never imports the app.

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

- **Approval review** (`components/approval/Review.tsx`, `react/approval.ts`, `core/parts/approval.ts`): `usePendingToolApproval` returns nothing for an action whose requests a browser card answers (`browserBandIdsFamily`, `isActionOwnedByCards`); `PendingBrowserApprovalNotice` and `showBrowserBand` are the composer's one button that scrolls to the card; `renderPreview`, `titleFor` and `toolName` are the host's words for a request; `KIND_LABELS` is typed over `ApprovalPreview['kind']` (so a kind upstream adds is a type error) and carries `email` and `whatsapp`; **Continue is drawn only once every request has a decision** (a disabled Continue read as a dead control).
- **Rows and header** (`messages/MessageRow.tsx`, `MessageRender.tsx`, `ContentRender.tsx`, `HoverButtons.tsx`, `useMessageActions.ts`, `MessageTimestamp.tsx`, `labels.ts`, `react/messages/host.tsx`): regenerate once with another voice or model (LOR-1055), "make recurring" on a person's own message (LOR-1081), the model an answer ran on, the system line of a browser handback (LOR-1154), the notice under a turn that stopped short; the toolbar fades in once when an answer streamed under that mount ends; `Elapsed.tsx` draws into the working row's slot when one is on screen; `MessagesView.tsx` takes `isTemporary` (the temporary bar pushes the thread down to `pt-24`).
- **Parts** (`parts/ProgressText.tsx`, `Reveal.tsx`, `ToolCall.tsx`, `WebSearch.tsx`, `Reasoning.tsx`, `Thinking.tsx`, `EmptyText.tsx`, `core/parts/toolLabels.ts`): a settled step's label and timings fade in once, only for a row this mount saw running (LOR-1021); `Reveal` is the one enter and leave transition of the thread; the failed-reveal pill uses the warning triangle (`parts/reveal.tsx`); a streaming web search shows up to three favicons, one per domain, or the globe, never both (`WebSearch.tsx`, whose `renderStackedFavicons` prop is gone).
- **Composer** (`composer/DuringRunSendButton.tsx`, `steering/Queue.tsx`, `Receipt.tsx`, `Frame.tsx`, `clearance.ts`): the during-run send is a split button, its primary is "send after this response" (queueing is the default), its chevron offers "add to the running answer" (LOR-1028), a queued chip shows Edit and Cancel as words and Edit is not in the More menu; the frame is inset by `px-5` at every width.
- **Pane and panel** (`pane/ChatPane.tsx`, `Screen.tsx` with `landingBandClassName`, `subagents/panel.tsx`, `conversation.tsx`): the welcome column scrolls when the window is too short; the subagent panel's header is solid with a hairline and shows the task's prompt as its title, falling back to the agent's name.
- **Formatting** (`core/format.ts`, `messages/time.ts`, `core/usage/format.ts`): every date, number, money and relative time goes through `core/format.ts` (`formatWhen`, `formatAgo`, `formatIn`, `formatDay`, …); the client's `utils/format.guard.spec.ts` fails a file that formats by itself, so a merge that brings a `toLocaleString` or `Intl.*` call in has to reroute it.
- **Wording and plurals:** upstream's strings say "subagent" and "child"; the head says "support agent" (the `agentVocabulary` spec). English plural families need `_one` and `_other` and no bare key (`Translation.spec`); a key that merely ends in `_other` or `_many` and is not a plural is renamed.

### What a merge must keep in `packages/client` and the app

- **One loading language.** `Spinner` is `MarkGlyph` with upstream's `tone` prop (`svgs/Spinner.tsx`, `components/MarkGlyph.tsx`; `Spinner.css` is gone); the keyframe `mark-draw` is in `packages/client/tailwind.preset.cjs`; the boot shell in `client/index.html` draws the same V (same `viewBox` `12 10 40 40`, `animate-mark-draw` on the path, pinned by `loadingSpinner.spec.tsx`). `Skeleton` stays removed, and a skeleton or `animate-spin` upstream adds becomes `Loading` or `InlineMark`.
- **Fork-only components and fields of `packages/client`:** `Button`'s `loading` and variants, `MarkGlyph`, `Select`, `DropdownMenu`, `RadioGroup`, `StatusBadge`, `ScrollFade`, `SendActions`, `ClaudeIcon` and the tenant's `ThemeProvider` and tokens; upstream removed `Select` and `DropdownMenu` and the merge put them back. Likewise the per-server MCP status function, endpoint and type in `data-provider`, and `NavLink`'s badge and group fields.
- **The status glyphs of a tool step:** failed is the warning triangle and rejected the circled x, in `StackedToolIcons.tsx`, `ActivityPhaseGroup.tsx` and the failed-reveal pill (the 2026-12-01 status-icons row).
- **Panels and menus take their corner radius from the theme role** (`rounded-theme-menu-panel`), never `rounded-xl` (`panelRadius.spec`); colours come from `--color-*` tokens in `tokens.css` (`palette.spec`).
- **New chats start on the soft default**, also on a cold load: `ChatRoute.tsx` and `useNewConvo.ts` do not wait for a stored agent.
- **The Settings dialog and the Agents marketplace stay removed** (Settings is the `/settings` route, `PageShell`); the Files side panel is gone from the rail (files are in the composer's "+" palette), as upstream has it. The agent builder is still the fork's: `AgentPanel` under `components/SidePanel/Agents/`, behind `access.agents: personal`.
- **Lint.** `apps/librechat/eslint-suppressions.json` came with v0.8.9 and records the design rules' (`shadcn/*`, `design/disabled-recipe`) existing violations per file; the fork's files were recorded in the same file by `npm run lint:design:suppress`. A merge that brings new violations in fork files re-records them the same way; a new file of the fork's own is written clean.

## Approval cards a model composes (LOR-992 to LOR-994)

All `TENANT-ONLY`; the contract, the rules and what is built are in `docs/write-approval-gate.md` ("Cards a model composes"), the owner's rows in `docs/design/DECISIONS.md` (2026-12-01).

- **Head, server side.** `packages/api/src/agents/hitl/card.ts` is the pure half (the composer's request, the schema its answer must fit, the facts band, the call's hash, `resolveCardClick`); `api/server/services/cardComposer/index.js` is the call (`TENANT_CARD_COMPOSER`, `{ model }`, written by `render-env.mjs` when `models.services.cards` or the title model is set) and reuses `services/quickPrompts/model.js` `completeForPerson`, which takes a `context` (the ledger row, `approval-card`) and a `signal`. `AgentClient`'s interrupt handler (`api/server/controllers/agents/client.js`) publishes the pause at once with the card code draws from the call (`waitingCardFor`: `pendingAction.card`, `status: composing`, and the server-only `cardBinding`), and `exposePendingApproval` then starts `finishCard`, which asks the model and writes its words into the stored pause through `ApprovalLifecycle.amendPending` (a guarded write that loses to a decision) and sends the pause again, filled, or without a card when the composer failed; `toClientPendingAction` strips the binding. `api/server/controllers/agents/resume.js` replaces the posted `decisions` with `resolveCardClick`'s when the body names a `card`. The `Agents.ApprovalCard*` types are in `packages/data-provider/src/types/agents.ts`.
- **Client.** `client/src/components/Chat/ActionCard/` (`ActionCard`, `ComposedApprovalCard`, `CardNote`, `ApprovalPointer`, `useComposedCard`, `model.ts`); `ThreadToolApproval` (`Messages/Content/ToolApproval.tsx`) and `QuestionBand` (`ToolResultCards/BrowserSessionCard.tsx`, which the browser panel draws too) draw the card for a call that has one; `Chat/approval/Review.tsx` (the app's wrapper of the composer's review) draws the pointer and no toggle for an action whose pending action has a card.
- **Edits to `packages/chat`** a merge must keep: `useResumeSubmit`'s `submitToolApproval(actionId, card?)` and the host's `submitToolApproval` body carry `card` (`components/approval/context.tsx`, `react/approval.ts`), and the app's `submitToolApproval` mutation posts it (`client/src/data-provider/SSE/mutations.ts`).
- **Specs.** `packages/api/src/agents/hitl/card.spec.ts`, `client/src/components/Chat/ActionCard/__tests__/`, the Settings services rules (`TenantSettings/__tests__/services.rules.test.ts`), `packages/core/tenant.test.mjs` and `render-env.test.mjs`, and the deterministic scenarios `write-composed-card` and `write-composed-decline` (the driver waits for the composer's words before it presses a button when a scenario pins them).

## Cards a voice presents (LOR-995, LOR-996)

All `TENANT-ONLY`; what the tool does and every rule it keeps is in `docs/write-approval-gate.md` ("Cards a voice presents").

- **Head, server side.** `packages/api/src/agents/hitl/presentCard.ts` (the tool, its strict schema, `normalizeCard`, `cardAsQuestions`, `cardOutcome`); `run.ts` equips it as a second `graphTools` entry wherever `ask_user_question` is equipped, with the names the agent holds (`agent.tools`, `toolDefinitions`, `toolRegistry`, read before the ask tool is taken off them), exempts it from the approval policy the way the ask tool is, and keeps it off eager execution. `isAskToolName` (`askUserQuestionTool.ts`) is how the stamping, the answer provenance and the abort filter (`resume.ts`, `protection.ts`, `GenerationJobManager.ts`) treat the two tools alike; `intent.ts`, `background.ts` and `schedules/authorization/run.ts` list the new name beside the old.
- **Shared rules.** `packages/data-provider/src/cards.ts` (`PRESENT_CARD_*`, the effects, `resolveOpenTarget`, `isActionableCardButton`): the server and the client read the same link rule.
- **Client.** `Chat/ActionCard/PresentedCard.tsx` (the card on the live pause and for a card that does not wait), `PresentedToolCall.tsx` (the stored call a reload reads), `presented.ts` (reading the card back from the pause's questions or the call's arguments); `Part.tsx` draws the live pause as a card in its `claim` renderer and the stored call in its `tools` map under `present_card`; `ActionCard` takes any button of the seven effects and draws no footer for a card with no composer model.
- **Tenant.** `voices[].asks` (`packages/core/tenant.mjs`, `sync-agents.mjs` puts `ask_user_question` in the agent's tools when it is true).
- **Specs.** `presentCard.spec.ts`, `presentCard.integration.spec.ts`, `resume.spec.ts`, `data-provider/src/cards.spec.ts`, `ActionCard/__tests__/PresentedCard.spec.tsx`, and the det scenarios `present-card-call-tool` and `present-card-unmounted-tool`.

## Every ask on the action card's frame (LOR-997)

All `TENANT-ONLY`. One frame, six states and one loader draw every question the head puts to a person; each ask keeps what is its own.

- **The frame (`packages/chat/src/components/card/`, exported from `@librechat/chat/components`).** `CardFrame` (the hairline whose colour is the state's, the padding and radius, an arrival of its own only when no `Reveal` brings the card in, a `bare` mode for a card placed by its own classes, a `tone` for a card that asks nothing of the person who reads it), `CardHeader`, `CardChip`, `CardFacts`, `CardActions`, `CardButton` (`intent`: approve, decline, primary, secondary, destructive; `loading` draws the V inside the pressed button and ignores a second press, the other buttons of the card go `disabled`), `CardFailure`, `CardStatus`, `CardFolded`. The states are `waiting`, `working`, `done`, `declined`, `expired`, `failed` (`state.ts`; `cardStateOfAsk` maps the model's own question's submit status). The package holds no wording: every label arrives said, and the chip's words are keys of the app's locales (`com_ui_action_card_state_*`).
- **Drawn on it.** `ActionCard` (approvals and a voice's own cards), `Chat/Asks/GateAsk.tsx`, `SecretAsk.tsx`, `Chat/Input/TenantTasksTray/TaskQuestion.tsx` and the plan and ask forms under it (`Chat/Agents/GateForms.tsx`), `PublishedArtifacts/ArtifactQuestions.tsx` (a `bare` frame floating over the page), and the model's own question in the thread, single and batch (`packages/chat/src/components/parts/ask/Question.tsx`, `Questions.tsx`). `Asks/AskCard.tsx` and its `AskFrame` are gone.
- **What stays each ask's own.** A password lives in the input's DOM node and never in state, a prop, a log or the page; a gate is answered by an option's position and once (a pressed button is busy and the others are off, an answered card has no button left); an artifact answer is recorded as it is given; a task's answer is an option's index, never its text; the browser's approval resumes the action and call its card names with the pressed button. The composer's popover (`AskUserQuestionPopover`) is composer chrome that the same question moves into and out of, and keeps its own surface and its buttons' size.
- **Edits to `packages/chat`** a merge must keep: the `card/` directory and its exports in `components.ts`; `Question.tsx` and `Questions.tsx` draw the thread card with `CardFrame` and take `promptId` (the id the active question's text carries, which names the frame).
- **Specs.** `packages/chat/src/components/card/__tests__/Frame.spec.tsx`, `parts/ask/__tests__/Question.spec.tsx` ("on the action card"), `Chat/Asks/__tests__/Asks.spec.tsx` (the password in no log, storage or page, a gate answered once), `ActionCard/__tests__/ComposedApprovalCard.spec.tsx` ("the browser band").

## What the head renders of an MCP server's `ui://` resource (LOR-998)

A tool result of a mounted MCP server may carry an embedded resource whose URI starts with `ui://`. None of the product's own servers return one; it can only come from a third-party server a tenant mounts. `packages/api/src/mcp/parsers.ts` takes every such HTML resource out of the text the model reads (the body is a whole document meant for the sandbox), keeps it with the message as `ui_resources`, and gives the model only its id and the marker `\ui{id}` (`\ui{a,b}` for several). Where the model writes the marker in its answer the head draws the resource in the message (`MCPUIResource.tsx`, `MCPUIResourceCarousel.tsx`, the markdown plugin `plugin.ts`); the tool-call card shows nothing of it (the 2026-12-05 row of `docs/design/DECISIONS.md`).

- **How it is drawn depends on the resource's type and the head's policy** (`mcpSettings.apps` of `librechat.yaml`, read by `resolveMCPAppsPolicy`). A plain `text/html` `ui://` resource (legacy MCP-UI) is drawn by `@mcp-ui/client` in a sandboxed iframe unless the setting is `false` (`legacyHtmlEnabled`). A resource of the MCP Apps type (`text/html;profile=mcp-app`) is drawn as an App view with the App Bridge, whose requests for an action the person approves in a dialog, only when the setting is `true` (`enabled`). The tenant render writes no value for `mcpSettings.apps`, so a head rendered by this product draws the legacy kind and not an App until an installation sets it.
- **What its buttons can do.** A button of a legacy resource is one of three kinds, `intent`, `tool` or `prompt`, and `handleUIAction` (`client/src/utils/index.ts`) turns it into a chat message that asks the model to do it; any other kind is ignored. It is a third party's content: the message asks the model for nothing the model could not do, the model's call meets the gate like any other, and the model may change the arguments of a `tool` button. It is not a card, carries none of the closed set of effects and is never an approval.
- **What it cannot do** that a card of the head can (`docs/write-approval-gate.md`, "Cards a voice presents"): name an effect the head checked (a `call_tool` limited to the voice's own tools, an `open` limited to its paths and `https`), pause the run and have the answer read against a stored record, or be shown in the folded, reloadable form of a card. The two do not share a code path: a `ui://` button posts a message, a card button answers a pause.

## More than one deployment

**One copy of the fork per owner of the deployment, rendered differently per tenant by the
overlay.** The owner is whoever hosts and owns the code, which decides where the repo lives and who
can read it.

- The owner's own assistant(s): this repo. A second deployment of the owner's (another product, another
  persona) is a second `tenants/<id>/tenant.yaml`, built from the same `apps/librechat` and told
  apart only by the overlay's brand render.
- A client deployment: their own repo, with its own copy of `apps/librechat` brought
  in by `import.mjs` (or by `git subtree add` without `--squash`) and its own config. Not a
  directory here, because a client's code should not sit in the owner's private repo, and their
  upstream bumps happen on their schedule.

## Building the image

The deployment ran the published `registry.librechat.ai/danny-avila/librechat-dev:latest`
unmodified until the fork existed. Since 2026-09-14 it runs a base image built from the fork, and
since LOR-629 it is built from this repo, with two commands from a checkout of `main` (a worktree
is fine, but `docker compose` and the services read the repo path they were started from):

```bash
git fetch upstream --tags       # the v* tags the release tag below is read from; add the remote as "Guards" says
node deploy/fork/base-image.mjs --ensure   # 7 minutes; instant when this source tree was already built
node deploy/overlay/build.mjs --tenant <id>
assistant up --tenant <id>      # node packages/cli/bin/assistant.mjs up --tenant <id>
```

`base-image.mjs` runs `docker build` with `apps/librechat` as the context and tags the image twice:

- `assistant-librechat:src-<tree12>`, the first twelve characters of `git rev-parse
  HEAD:apps/librechat`: a name that is a function of the source, which the `boot` and `det` jobs
  look the base up by;
- `assistant-librechat:<base tag>`, when an upstream `v*` tag is reachable from HEAD, which is the
  name the overlay build and `LIBRECHAT_IMAGE` use.

**The image carries the source it was built from**: `org.opencontainers.image.revision` is the git
**tree hash** of `apps/librechat` (the fork has no commit of its own any more, and the tree is the
content itself, so a commit that changes nothing in the fork changes nothing in the label). The
script refuses to build when the working copy differs from `HEAD` under `apps/librechat`, because
the label would name a tree the image was not built from. `--ensure` skips the build when an image
tagged for this tree already carries it, `--prune` removes `src-*` tags older than a week (4.4 GB
each), `--no-release-tag` skips the second tag.

**The base tag is `<upstream-tag>-product.<yyyymmddHHMM>.<tree7>`**
(`v0.8.8-product.202610191432.a1b2c3d`), with no patch count in it: `<upstream-tag>` is the nearest
`v*` release tag reachable from `HEAD` (`--match 'v*'` matters, upstream also tags Helm chart
releases under `chart-*`, often on the same day as the app release, and plain `git describe
--abbrev=0` picks whichever is fewer commits away), `<yyyymmddHHMM>` is the committer time in UTC of
the last commit that changed `apps/librechat` (the source's time, not the build's and not an
unrelated commit's, so a rebuild never invents a second name for it) and `<tree7>` is the first
seven characters of the tree hash, which makes the tag unique and names the exact source. A version
sort (`sort -V`) orders tags by release, then by time. The tags built before 2026-10-19,
`<upstream-tag>-product.<n>` with `<n>` the number of commits over the tag (the last one
`v0.8.8-rc3-product.57`), their overlays (`...-product.57-<tenant>.1`) and the dated ones whose
last part is a fork commit (`...-product.202610191432.fc22435`) stay valid names: nothing parses a
tag back apart, so a rollback to one is the same `docker tag` or `<state>/image` edit as before.
`deploy/fork/base-tag.mjs` is the one derivation (`node deploy/fork/base-tag.mjs [<ref>]` prints
it); `deploy/overlay/build.mjs` calls the same function (`docs/overlay.md`), so the base and the
overlay agree on the release and the source.

**The CI `image` job builds the same image, and `boot` and `det` refuse a base built from another
tree** (`packages/cli/lib/ci-boot.mjs`, `assertBaseMatchesSource`, which replaced the check against
the submodule's gitlink): they read `git rev-parse HEAD:apps/librechat`, look up
`assistant-librechat:src-<tree12>` and compare its revision label with the full hash. There is no
`assistant-librechat:tenant` tag to move by hand before a PR any more; a base built for another
tree, or by an old `docker build` with no label, fails with both trees named. Pass `--base <image>`
to `ci-boot.mjs`, `run-det.mjs` or `build.mjs` to use a different one, the label check still holds.

**This needs the `upstream` remote's tags.** The repo's own `origin` carries none of upstream's
`v*` tags; a checkout that never fetched them (CI's `actions/checkout`) cannot derive the release
name, which is why the `image` job tags only `src-<tree12>`, and why `images.yml` fetches upstream's
tags (and the full history `git describe` walks) before it derives one.

Measured 2026-09-19: `npm ci` plus `npm run frontend` inside the image take **7m12s** and produce
**4.4 GB**; the frontend build alone outside the container is 33s on this box. Upstream's
`NODE_MAX_OLD_SPACE_SIZE=6144` fits, which disproves the note that used to sit in `compose.yml`
claiming the box had no memory for it.

**Why the whole artifact and not an overlay.** The API in the image is plain unbundled
JavaScript under `/app/api`, so a backend-only change could be a `COPY` on top of the published
image with no build step. That stops working the moment a change touches both halves, which the
message channel does: mounting our own `client/dist` over a published image pairs a client built
from one upstream commit with an API from another, and nothing reports the mismatch. One build
from one source is the only shape where the two agree. The price is that an upstream bump is now
`deploy/fork/upstream.mjs release` plus 7 minutes, instead of `docker pull`.

Publishing the base to a registry (both platforms) is not wired: nothing in
this repo's workflows pushes it, and the fork repo that was to do it is retired. Until something
does, a `--push` overlay build points `--base` at the local name (`docs/overlay.md`).

**This is the base, not what a tenant actually runs.** `docker compose`'s `LIBRECHAT_IMAGE`
points at a second image built on top of the base above by
`node deploy/overlay/build.mjs --tenant <id>` (`docs/overlay.md`), tagged
`assistant-librechat:<base tag>-<tenant>.<m>`: the same base tag
that names the base plus the tenant it was stamped for plus a sequence number, so two overlay
builds from the same base are visibly the same before either one loads. Rebuild this base only
when `apps/librechat` itself changed; rebuild the overlay for a brand-only
change.

**Iterating on the client** without paying the 7 minutes each time: build the frontend on the
host (`npm run frontend`, ~30s) and bind-mount `client/dist` over the container's copy through a
throwaway compose override. Useful while developing, never the deployed shape, and remember that
`/app/client/dist/assets` also holds `.br` and `.gz` copies of every asset: those are what the
server actually serves, so a hand-edited `.js` there changes nothing.

## The deployment-skills hot reload (LOR-497)

LibreChat loads "deployment skills" (a directory of `<name>/SKILL.md`, `DEPLOYMENT_SKILLS_DIR`) once
at startup. The self-learning loop (`docs/skills.md`) rewrites that directory all day, and a
restart of the api would cut live conversations, so the `product` branch carries
`packages/api/src/skills/deploymentWatch.ts`: with `DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS` set
(minimum 1000; the tenant env renders 5000 with `features.skills`) it polls a signature of the
tree and, only on a change, re-runs the loader and swaps the registry in one assignment. Unset,
nothing changes: no timer, no different version numbers.

`DEPLOYMENT_SKILLS_DIR` takes several directories joined by the path delimiter (`:`), read in order (LOR-630):
the product's own skill trees (`/skills-product/shared`, `/skills-product/vera`) come first, then the team's skills
(`/skills/team`, LOR-707, a directory of the learned working copy that an administrator writes from Settings), the installation's
learned skills (`/skills`) last, because they have different writers and different git histories and must not be
merged on disk. The watcher's signature covers every directory. A duplicate name inside one directory still fails
the load; a name an earlier directory already has is skipped with a warning in the later one, so a learned skill can
never freeze the catalog or shadow a product skill (`docs/skills.md`, "The product's own skills").
`DEPLOYMENT_SKILLS_OWNER_DIRS` (a subset of that list) marks the skills of those directories
`sourceMetadata.ownerOnly`: `mergeDeploymentSkillIds(ids, { includeOwnerOnly })` leaves them out for a person who is not the owner
or an administrator on a multi-user head (`canUseLearnedSkills` in `tenantAccess.js`), so the list, the skill tool and the agent's
allowlist cannot reach them, and `canAccessSkillResource` and the agent-management routes answer not found for their ids (LOR-696).
The render no longer sets `DEPLOYMENT_SKILLS_OWNER_DIRS` (a person's learned skills are their library's now, LOR-920), so on a rendered head no
directory is owner-only; the loader and these checks stay in the code as dead configuration, for a head that sets it by hand.
`/skills/team` is not in that list, so every person resolves the team's skills. `DEPLOYMENT_SKILLS_OPTIONAL_DIRS` (also a subset, `/skills/team`) names directories that may be absent: one that is missing is skipped instead of failing the load, since a fresh installation has no team directory yet and git removes it with its last skill. **Personal skills (LOR-708)**: with several users
the database skills of the head's own skills feature are their author's alone, by one helper (`api/server/services/Skills/personal.js`:
`ownSkillIds`, which narrows what the ACL gives a person to the skills they wrote, and `withOwnSkillIds`) used at every place a
run's skills are resolved (`withDeploymentSkillIds` in `skillDeps.js` for the chat, responses and OpenAI-compatible runs, the
agent list's viewer scope, the skill states, the `/api/skills` list, whose public list and tenant-wide manager listing are off) and
`ownsPersonalSkill` where a skill is read by id (`canAccessSkillResource`, the agent-management routes in `management.ts`);
`markPersonalSkillIds` in `packages/api/src/agents/skills.ts` lets `resolveAgentScopedSkillIds` add the person's own skills to a
voice's `selected` allowlist, and `/api/config`'s `personalSkills` (the tenant layer is on) lets the `$` picker offer them on such an agent too
(`filterSkillsForPopover`'s `isOwn`, `SkillsCommand.tsx`); `skills.create` is `requireSkillCreate` on the routes that write one and `canCreateSkill` for the agent's
authoring tool, and sharing one (`PUT /api/permissions/skill/*`) is refused. The Settings
area's Skills area reaches the skills service through `api/server/routes/tenantTeamSkills.js` (mounted at `/api/tenant/team-skills`,
404 unless `TENANT_SKILLS_URL` and `SKILLS_API_KEY` are set, audience `skills`, a table of routes like the Settings proxy;
`/api/config` carries `teamSkillsEnabled`).
**The skills area (LOR-727, all `TENANT-ONLY`)**: the proxy also forwards `GET /catalog` (`history`, `undo` and `catalog` are names the service
refuses for a skill, so none shadows a `/<name>` route). The deployment loader records `sourceMetadata.root`, the last segment of the
directory a skill came from (`shared`, `head`, `team`, `skills`), so the skills page can tell the origin of a row without a second
request (`classifySkill` in `client/src/components/TenantSettings/skills/origin.ts`: not deployment is personal, `ownerOnly` is learned,
`root: team` is the team's, a product tree otherwise). The skills page's rows, filters and detail read it further than the Settings area
does (below, "The Skills page: everything that reaches the person"). `createSkill` and `updateSkill` of the skills routes, the handlers and the agent's
authoring tool are wrapped by `refuseDeploymentName` and `refuseDeploymentRename` (`services/Skills/personal.js`): a personal skill may
not take the name of a product or team skill, refused as a validation issue `NAME_TAKEN`.
On an upstream merge keep those three wraps and the `root` line in `loadDeploymentSkillsFromDirectories`.

Two behaviours to know. A reload that throws (a duplicate name, a half-written file) keeps the
previous registry and logs a warning until the directory changes again. And while the watcher is
on, a deployment skill's `version` is a hash of its content instead of the constant 1, because
the code-sandbox upload cache and the prime dedupe are keyed by id plus version: without it a
changed skill would keep serving its old bundled files. Upstream has no equivalent.

### Each person's library (LOR-920)

The head reads each person's library (`docs/skills.md`, "Each person's library") for that person only. `DEPLOYMENT_SKILLS_PEOPLE_DIR`
(`/skills/people` with `features.skills`; not part of `DEPLOYMENT_SKILLS_DIR`) is read by the same loader:
`<dir>/<person key>/skills/<name>/SKILL.md` becomes a skill seeded `deployment-skill:person:<key>:<name>` (its files too, so two people's
skills of one name never share an id), with `sourceMetadata.person`, `.voices` and `.agents` from its `metadata`. The registry indexes
names to a list, so those skills coexist and `getByName` picks the one in the caller's accessible ids. `ids` and
`mergeDeploymentSkillIds` take a `personKey` (`userKeyOf(req.user)` in `skillDeps.js`, the skill states and their pruning) and include
only that person's skills; with none, no library skill. A person's skill named like a product, team or learned skill is skipped for that
person with a warning naming the key, and a malformed one is skipped with a warning too, so neither can freeze the shared catalog. The hot
reload's signature covers the people directory (`computePeopleSkillsSignature`).

A library skill reaches a voice only when its `metadata.voices` names it: `TENANT_VOICE_AGENTS` (`{ "<agent id>": "<voice id>" }`, rendered
from the agent sync's `agents.json`, so it is empty until the first sync has run and a render follows) tells `resolveAgentScopedSkillIds`
which voice an agent is. It drops the person's library skills that name another voice from every branch (scope all included) and adds
the ones that name this voice after the allowlist, the way `markPersonalSkillIds` adds personal skills; a subagent is resolved with its
own agent id. An agent that is no voice gets none.

The renderer wraps BLOCK 1's body and BLOCK 2's body in `<!-- assistant:rules -->` and `<!-- assistant:profile -->` marker lines
(`packages/core/render-prompt.mjs`, kept apart by `prompt-dewrap.mjs`). `fillPersonRules` (`packages/api/src/agents/personRules.ts`), run in
`initializeAgent` before `replaceSpecialVars`, swaps in the signed-in person's `rules/rules.md` then `rules/writing.md`, and
`rules/profile.md`, from the people directory when they are not empty (cached by mtime and size), and strips the markers and the blank
run they leave either way: a person with no files reads the text a tenant read before the markers.

The head's own skills page writes a person's OWN skills through the skills service's `/v1/library/` routes in tenant mode (LOR-920).
`api/server/services/Skills/library.js` is the client (`TENANT_SKILLS_URL`, `SKILLS_API_KEY`, the signed identity of `req.user` for the
audience `skills`; `enabled()` also needs `DEPLOYMENT_SKILLS_PEOPLE_DIR`, so a head without the library keeps writing the database) and
`libraryPage.js` is the middleware `routes/skills.js` puts in front of the page's database handlers (`list`, `create`, `importSkill`,
`get`, `patch`, `remove`; each calls `next()` when the library is off). A create or import writes with
`audience { voices: every voice of TENANT_VOICE_AGENTS, agents: false }` and `origin: 'authored'`; an update leaves the audience out. A `.md`
import is the skill, a zip or `.skill` is its SKILL.md plus `references/*.md`, and anything else in it is refused with a sentence. After a
write the answer carries the skill and the registry is reloaded once (`checkDeploymentSkillsNow` in `deploymentWatch.ts`), so the list does
not wait for the watch's next tick. The page tells the client a library skill is the person's own (`author` is the person; the client's
`classifySkill` reads `sourceMetadata.person` as personal). `ownSkillIds` (`Skills/personal.js`) reads no database skill of a person once
the service's `databaseCopy.complete` is true for them. The GitHub skill sync is off with the tenant layer (`Skills/sync.js`, the admin
`/sync` routes). A merge of upstream must keep: the `libraryPage.*` handlers in the routes of `routes/skills.js`, the `tenantActive()`
guards in `sync.js` and `routes/admin/skills.js`, the early return in `ownSkillIds`, the `export` of `serializeSkill` (`handlers.ts`),
`personSkillId` (`deployment.ts`) and `checkDeploymentSkillsNow` (`deploymentWatch.ts`), and the person branch of `classifySkill`.

### The Skills page: everything that reaches the person (2026-11-20, LOR-924)

The head's Skills page lists everything that reaches the signed-in person (the product's skills, the team's, their own, their agents',
the ones learned from chats, external ones), says where each comes from and where it arrives, and holds the always-on rules and the
agents' proposals as a pinned entry at the top (`docs/design/DECISIONS.md`, 2026-11-20; `docs/skills.md`, "Each person's library"). Everything
below is `TENANT-ONLY`, under `client/src/components/Skills/library/` and `api/server/routes/tenantLibrary.js`.

- **The routes** (`routes/tenantLibrary.js`, mounted at `/api/tenant/library`, behind `requireJwtAuth` and `requireSection('skills')`, `Cache-Control:
  no-store`, 404 unless `library.enabled()`): a call of the skills service's `/v1/library/` API through the client of the cutover
  (`services/Skills/library.js`, whose `request(user, method, path, body)` is the one door), signed for `req.user` (audience `skills`). The
  person is the session's: no query, body or header names another, no header of the caller is forwarded (the machine headers are the
  machine relay's alone), and every part of a request is checked against its own shape and rebuilt before it is sent (a body carries
  only the fields the service takes). `GET /skills` (the library's list with each skill's `audience`, `origin` and dates, `canWrite`, and
  `voices`, the tenant's voice ids), `POST /skills/:name/audience` (`{ voices?, agents?, machines?, why? }`, `machines: null` is every
  machine), `GET /history[?name&machine&file&limit]` (`file`: `rules/<file>.md` or `machines/<id>/notes.md`), `POST /undo` (`{ commit, why? }`), `GET /rules` and `PUT /rules/:file` (`profile.md`,
  `rules.md`, `writing.md`), `GET|PUT /machines/:id/notes`, `GET /proposals[?state=open|approved|refused]` and `POST /proposals/:id`
  (`{ decision: approve|refuse, why? }`). There is no route to make a proposal (only an agent does) and none for the sources. The service
  answers `{ ok: false, code, message, problems }`, which passes through with its status; the service's own 401 (the head's bearer
  refused) is a 502, as in the library client. An audience change and an undo reload the head's skills registry at once
  (`checkDeploymentSkillsNow`), so the next list has it.
- **The list** (`sidebar/SkillsSidePanel.tsx`, `lists/SkillListItem.tsx`, `library/RowMeta.tsx`): the page's own list (the database
  handlers, `libraryPage.list`) is joined by name, for the skills whose `sourceMetadata.person` is set, with `GET /skills` of the library (one
  query shared by every row, the detail and the rules). A search (the page's, to the server), an origin filter (All, Yours, Your agents',
  Learned, Team, Product, External: `originOf` in `library/model.ts`, from the library's `origin` for the person's skills and from
  `classifySkill` for the others) and a destination filter (Everywhere, Voices, Coding agents and one chip per connected machine, from
  `GET /api/machines`, a memory-only key and a disconnected machine left out: `reaches`); both are chips (`library/Chips.tsx`, native radios under one name, wrapped: one tab stop and the arrow keys) and work over the loaded rows, so the list keeps loading pages while one is on. A row shows the origin as a neutral tag and where the skill arrives in words
  (`library/words.ts`: "Voice Vera", "Coding agents · only on devbox", "Voices and coding agents"); a product skill's reach is its tree's
  (`readersOf`), the team's is every voice. Order: yours, your agents', learned, external, the team's, the product's. Nothing is said by
  name until the voices' names (the Connections state's) and the machines are read (`Directory.ready`), so no id shows where a name will.
  Without the library (`GET /skills` is 404) the list is what it was, with the origin read from the loader's marks and no pinned entry.
- **The pinned entry** (`library/PinnedRules.tsx`): «Regole sempre attive» / "Always-on rules" above the list, a link to `/skills/rules`, with a badge counting
  the open proposals (`GET /proposals?state=open`, read again every minute). `/skills/rules` is its own route in `routes/index.tsx`, ahead of
  `skills/:skillId`, and `SkillsView` shows `library/RulesView.tsx` in the main pane for it.
- **A skill's detail** (`display/SkillDetail.tsx`, `library/SkillReach.tsx`): under the name, one line (`library/Provenance.tsx`): the
  origin, who wrote it and who last changed it, read from `GET /history?name=<skill>&limit=100` (the actor trailer: `person:`, `agent:<key>/<machine>/<agent>`, `run:`,
  `learner:<key>/<voice>`, `team:`). A history shorter than 100 is the whole of it, so its oldest `create` is the writer; a longer one
  only says who changed it last. An external skill says its source and when it was refreshed; a product or team skill says so. «Arriva a»
  (`library/AudienceBox.tsx`) is the audience itself for a skill of the person's library, written through the audience route one
  change at a time and shown at once (taken back when the service refuses, with its words): a checkbox per voice the person may use, a checkbox for the coding agents, and, with them on,
  every machine or only some (radio, then a checkbox per machine; taking the last machine away is every machine again; none is written until one is ticked).
  The audience of an external skill is editable too, its text is not (`SkillDetail` hides Edit and Delete for it). A product or team skill, or a role
  without `skills.create`, shows the same facts as words. «Storia» (`library/HistoryList.tsx`) lists the skill's commits (what, who, why,
  when) with «Annulla» on each, which posts `/undo` for that commit (the service refuses one that touched more than the library, or does
  not apply cleanly, and the page shows its sentence).
- **The rules view** (`library/RulesView.tsx`): the always-on size against its limit (`GET /rules`: `tokens`, `limit`) as words and a meter,
  then tabs: Proposals (with the count), Who you are (`profile.md`), Rules (`rules.md`), How to write (`writing.md`) and one per connected
  machine (its notes). It opens on the proposals when some wait and on the rules otherwise, and keeps the tab once it has landed; the tab is
  `?tab=` in the address. A proposal card (`ProposalCard.tsx`) says who proposed it and when, which text, the reason in the agent's words and a line diff of
  before and after (`lineDiff`, a longest common subsequence by line), with «Applica» and «Rifiuta»; the service applies a yes in the same commit
  only if the text it replaces is still in the file exactly once, and the card shows its refusal when it is not. Each file tab (`TextEditor.tsx`) is an
  editor with Save (a rules file's `PUT /rules/<file>`, a machine's `PUT /machines/<id>/notes`) and its history (`GET /history?file=<target>&limit=10`: the commits that touched
  that file, an approved proposal's among them, which the service finds by path and names with a `Target` trailer). A role without `skills.create` reads and decides nothing.
- **When the skills service does not answer** (`useLibraryState`: `off` is a 404, the library is not on here and the page is what it was; `unreachable` is any other error;
  the library is asked again every 30 s until it answers): nothing the service knows is shown and nothing is made up in its place. The list shows one notice with Try again, no
  origin tag and no reach words, the two chip groups are disabled and show everything in the order the page gave, and the pinned rules entry stays with «Non raggiungibile» in
  place of a count; a skill's detail shows the notice instead of the line, «Arriva a» and «Storia»; the rules view says the service could not be reached.
- **Undo** reads the library again and then the head's own skill queries (the list, the skill by id, its files); when the undo took the skill away (it undid its creation) those
  queries are forgotten and the page leaves for `/skills`. `SkillBoxes` is keyed by the skill, so an error or a half-made machine choice never shows on the next skill.
  With the boxes the skill's text has no scroller of its own (the page scrolls): a nested scroller was one a keyboard could not reach on a phone.
- **Tests**: `routes/__tests__/tenantLibrary.spec.js` (identity from the session only, no caller header forwarded, every route's
  shape and what it rebuilds, the refusals as the service said them), and, against mocked routes (`client/test/skillsLibrary.ts`),
  `sidebar/__tests__/SkillsSidePanel.spec.tsx` (the filters, the pinned entry and its badge), `library/__tests__/SkillReach.spec.tsx` (the
  audience writes, the history and the undo), `RulesView.spec.tsx` (tabs, apply and refuse, a rules save, a machine's notes) and `model.spec.ts`.
  A merge of upstream must keep the `rows` of `SkillList`, the `origin` and `reach` props of `SkillListItem`, the filters and pinned entry of `SkillsSidePanel`,
  the `skills/rules` route and its branch in `SkillsView`, and the three additions to `SkillDetail` (the line, the boxes, and Edit and Delete hidden for an external skill).

## Approvals inside a subagent (2026-09-30)

A gated tool called by a subagent looped: each Approve restarted the child from its task message
and asked again, and the gated call never ran (measured on a seven-ticket Jira batch: six
approvals, no `createJiraIssue` result in any child checkpoint). Cause: `LazyMongoSaver` (`packages/api/src/agents/checkpointer.ts`)
keeps a checkpoint only when a resumable write for it arrives first, which holds for the parent
run (it asks LangGraph for `durability: 'exit'`) but not for the child graph the SDK starts
itself. The child's checkpoints were dropped, so the SDK found nothing to resume and forked a
fresh child. The patch persists every checkpoint and write whose `thread_id` starts with
`subagent:` (the SDK's private prefix, mirrored as a constant) and prunes those threads with the
generation. `api/server/controllers/agents/__tests__/subagentApprovalResume.e2e.spec.js` drives
the real run, SDK executor, saver and resume controller with a fake model and a fake gated tool,
and fails if the prefix drifts after an SDK bump. Not verified against a live gated call from
a client voice: the Jira and Linear write asks were removed the same day, so the gates that
remain reachable from a subagent are mail, calendar, WhatsApp and the CRM.

## The out-of-band message channel (LOR-334)

The first tenant change, and the reason the clone exists. Four files, plus one line in each of
five upstream ones:

- `api/server/routes/tenant.js` — `POST /api/tenant/inbox` writes a message into a conversation
  as the assistant. The bearer token is checked in constant time against a `tokens -> userId`
  map (`TENANT_INBOX_TOKENS`, rendered from `tenant.inbox.senders`, LOR-405: the fork's own
  `docs/tenants.md` names the mechanism), one row per sender rather than the single fixed
  token/user pair this route used to carry, so a deployment with several senders (a client tenant)
  tells them apart. `GET /api/tenant/inbox/stream` is the SSE fan-out to every open tab, and
  `/api/tenant/push/{key,subscribe}` records a browser's Web Push subscription. LOR-600 adds
  `/api/tenant/notifications/{seen,handled}`, which leave a close request for the host. LOR-1154 adds
  `POST /api/tenant/resume`, with the same sender token: it starts a conversation's next turn when the person hands a
  browser back (a `continue` delivery of the agent trigger service, `api/server/services/tenantResume.js`), and the
  stream's `resume` event tells the open tabs to listen for the run (`docs/servers/browser.md`, "The conversation resumes
  by itself"); `MessageRender` (`packages/chat/src/components/messages/MessageRender.tsx`) draws that turn's input as a system line through the host's `renderBrowserReturned` (`Providers/hostSlots.tsx`, `Content/BrowserReturned.tsx`).
  **A post made while a turn is answering in the conversation is held until that answer is saved
  (LOR-655, 2026-10-19; `api/server/services/tenantInboxTurn.js`).** The route picks the thread's leaf as the
  new message's parent, and during a turn the leaf is the person's own message, because the answer is saved when the
  turn ends: dispatch's "task started", posted from inside the turn that started the task, was saved 8 and 15 seconds
  before Vera's answer with the same parent, so the answer showed "2 / 2" and the announcement hid behind "1 / 2".
  Now the route looks up the conversation's generation job (its stream id is the conversation id): a job of the same
  user that is `running` or `requires_action` whose response message is not stored yet holds the post. The sender is
  answered at once with `202 { messageId, conversationId, deferred: true }`, the id the message will have (the turn can
  be waiting on the very call that posted, so the route never waits in the request), and the message is written
  once the answer is saved, plus one second for the open tab, whose own final handler rewrites its copy of the thread
  from the stream's last event. Posts of one conversation also run one after the other, so two held together follow
  one another instead of becoming siblings. A turn that never saves its answer releases the post after 30 minutes,
  under the leaf it finds; a job lookup that fails holds nothing. The held post is memory: an api restart in between
  loses the line (the push the sender sent for it already reached the phone). Tests:
  `routes/__tests__/tenantInboxTurn.spec.js`, `services/__tests__/tenantInboxTurn.spec.js`.
- `client/src/hooks/useTenantInbox.ts` — renders it live, toasts it (from the sender's
  plain-text `preview`, never raw markdown) when it lands in another thread, registers the push
  subscription, and posts the page's presence (`POST /api/tenant/presence`, focused and touched
  in the last minute) so the sender knows which device the person is looking at. It also reports the
  conversation on screen (`POST /api/tenant/notifications/seen`, LOR-600) so its notifications close
  on every device.
- `client/sw/tenant-push.js` — the service worker half: the one system notification the chat
  raises, always shown under the sender's `tag`, and focuses or opens the right conversation on
  click (on the task a push names, `?task=`). A push carrying a `url` (a gate's one-time
  decision link from the escalation service, LOR-585) opens that link in a window of its own
  instead and stays on screen until handled. A `{ type: "close" }` push closes what it names; a
  click reports its tag to `POST /api/tenant/notifications/handled` (LOR-600, below).
- `client/src/hooks/useNotificationOpen.ts` — the page's half of a tap while the app is open (LOR-749): the worker asks
  the page to open the push's path and the page answers, on the route it is on through the router, on another by loading
  the address (details under "The question cards" below).
- Registered in `api/server/routes/index.js`, mounted in `api/server/index.js`, called in
  `client/src/routes/Root.tsx`, emitted and excluded from the precache in
  `client/vite.config.ts`. Each line carries a `TENANT-ONLY` comment, so `pre-push` catches it if it drifts toward a `pr/*`
  branch.

### Notifications: who is told, and when (Slack's rule)

The page raises no system notification of its own any more. The host sender
(`packages/dispatch-mcp/push-routing.mjs`) reads `presence.json`, written by the api container
next to `subscriptions.json`, and decides per message:

| state at send time | what happens |
|---|---|
| a device is active (focused, touched within 75s) and it is the phone | nothing is pushed anywhere; the page shows it |
| a desktop is active | nothing now; the phone is pushed after 2 minutes (`PUSH_MOBILE_DELAY_MS`) only if nobody is active by then |
| nobody is active | every subscribed device is pushed at once |

A presence record ages out on its own, so a killed tab cannot keep the phone silent, and with
no presence data at all every device is pushed (the behaviour before this existed). The delayed
wave runs in a detached copy of `librechat-say.mjs --escalate`, so a short-lived CLI caller can
exit. Pushes go out with `Urgency: high`: with `normal`, an Android phone in Doze holds the push
until its next maintenance window. Every push ends in `showNotification` because iOS revokes a
subscription after a few silent pushes. The push payload and the toast carry `plainPreview`
(`packages/core/chat-strings.mjs`) of the message, so markdown never reaches either. Each
`say` logs one `[push]` line with the plan and the counts.

**The VAPID private key never enters the container.** The api process runs third-party MCP
servers and a browser, so it only records subscriptions into `/app/tenant-push`
(bind-mounted from `~/.local/state/librechat-push`); the host's `librechat-say.mjs`
(`packages/dispatch-mcp/librechat-say.mjs` in the assistant repo since LOR-405; it speaks
this route's own protocol, not a corpus-shared concern) reads that file and signs and sends
through `packages/dispatch-mcp/web-push.mjs`, with the key pair in
`librechat-vapid.json` in the assistant's config home (`~/.config/assistant`, 0600). A `410`/`404` from the push service drops
the subscription from the file, which is what keeps it from becoming a list of failures.

`web-push.mjs` implements RFC 8291 and RFC 8292 on `node:crypto` rather than pulling the
`web-push` package, because it is one call from one caller and Node has every primitive. It
was moved from the shared agent corpus into that package by LOR-499. It was verified by
decrypting a real send exactly as a browser does (shared
secret, `WebPush: info` context, `aes128gcm` header block, `0x02` record delimiter) and by
checking the ES256 VAPID signature against the public half, then end to end through FCM: a real
subscription from a headless Chrome received the push and the worker showed the notification
with the chat closed.

**What the person has to do once, per browser**: open the chat and allow notifications. The hook arms
that prompt on their first click after a message arrives, so it appears with a reason rather than
on load, and subscribes as soon as the permission is granted.

**Why not `POST /api/agents/v1/events`**, which is upstream's own asynchronous entry point: that
endpoint exists to make the agent *do* work, and it spends a model call writing its own words.
Here the words already exist (a worker's note, a run's outcome) and have to arrive verbatim, at
no cost, with the run's identity on them. It is a write plus a fan-out, not a generation.

**Why the client had to change at all.** Upstream tells a tab about work it did not start only
through `/api/agents/chat/active`, and that poll switches itself off while nothing is listed
(`getActiveJobsRefetchInterval` returns `false` once the grace window passes). Measured
2026-09-14: a message inserted into the open conversation was still invisible 20s later, and a
simulated window focus did not reveal it either; only a route change that remounted the thread
did. So there is no server-only way to make an open tab notice this.

### Closing a notification once it is handled, on every device (2026-10-15, LOR-600)

Slack's other rule: a notification handled on one device is gone from the rest. It needed three
things the channel did not have, all in the commit that carries the push.

**Every push has a name.** `tag` is set by every sender and is the only handle the host keeps on a
notification once it has left (`packages/core/push-tags.mjs`, thrown on by `pushToSubscribers` and
`pushToEveryDevice` when it is missing):

| Push | `tag` | Sent by |
|---|---|---|
| a chat message (`say`, routines, watches, a handoff's end) | `chat-<conversationId>`: one per conversation, the newest replaces the older | `librechat-say.mjs` |
| a dispatch run's own words (its start, `tell_owner`, its trace, its end) | `run-<identifier>` | `say({ run })` from `dispatch.mjs`, `server.mjs`, `dispatch-observer.mjs` |
| a gate's decision link | `gate-<gateId>` | `gate-delivery.mjs` (it returns the tag; `server.mjs` keeps it in `postedGates`) |
| a browser action waiting for the person's yes in the chat | `browser-ask-<toolUseId>` | `browser-gate-route.mjs` |

The payload also carries `at`, the sender's clock, which the worker sets as the notification's
`timestamp`. The worker shows a push under its tag, so a newer push replaces an older one on the
device, and its fallback (a sender that sent none) is `chat-<conversationId>`, the host's name for it.

**Three things close one.** A `{ type: "close", tags, conversationId?, at }` push goes to **every**
subscription, never routed by presence (the device the person is looking at may have shown it too, and a close
is invisible), except the device that reported a click, which closed its own notification first:

1. *A notification is clicked.* The worker closes it, then `POST /api/tenant/notifications/handled`
   with `{ endpoint, tag, conversationId }`. A worker has no JWT, so the subscription's own endpoint
   is the credential: the route compares it in constant time with every stored subscription, answers
   `403` for one it does not hold, and rate-limits (20 a minute per device, 200 for all known ones, and
   30 a minute for guesses, on a bucket of their own so a flood cannot take a real click's place). A
   gate's tag is accepted and ignored: its link has to stay on the other devices until the question is
   answered. A click on anything with a conversation also counts as that conversation seen.
2. *The conversation is on screen.* `useTenantInbox.ts` posts `POST /api/tenant/notifications/seen`
   (JWT) with the open conversation when the tab is visible and focused: when the page comes back into
   view, when the route changes to a conversation, and, forced, when a message lands in the open one.
   Debounced 1.5 s; a repeat for the same conversation inside 15 s is not sent. The close names the
   conversation's chat tag, and the worker also closes the conversation's run notes and browser
   questions (their `data.conversationId`), but never a gate's link.
3. *A question is answered.* A gate on the decision page (or in the head, or ended with its run):
   `packages/escalation/server.mjs` closes `gate-<id>` when `decideGate` resolves and again from the
   poll for every pushed gate that is no longer pending (`gate-close.mjs`, once per gate, `closedAt` in
   the state). A browser question: `chatDecision` in `browser-gate-route.mjs` closes
   `browser-ask-<toolUseId>` the moment the card's answer is recorded.

**The VAPID key still never enters the container.** The two routes only write a request file into
`close-requests/` beside `subscriptions.json` (same temp-and-rename as the other files). Only
`*.json` counts towards the limit of 100 waiting; past it both routes answer `503` and log, since the
host has stopped draining and a `204` would say the close was queued. The escalation service drains
it every 2 seconds, one drain at a time (`drainClosures`). Nothing in the directory is trusted: the api
process runs third-party MCP servers and can write there. A file is read only if `lstat` says it is a
regular file of at most 4 KB (a FIFO would stall the service's event loop, a symlink or a huge file
would read something that is not a request); anything else, and every file that is neither a `.json`
request nor a `.tmp` younger than a minute, is removed unread. Each request is deleted before it is
acted on, one older than 10 minutes is dropped, at most 20 are taken per pass, and a file can only name
chat tags and a conversation: `gate-*` and `browser-ask-*` tags are stripped, because those are closed
in-process by the escalation service when the question is answered, never on a container's word. It
sends the close with `closeNotifications`. Only the escalation service drains: a tenant that runs the
head without it has the tags and the replacement, not the cross-device close. `/seen` does not check
the conversation against the signed-in user (one account owns every subscription here); a deployment
with several users has to add that.

**Why a close is not sent every time, and not to every device.** Two records beside the others, both
host-written. `sent-tags/<tag>.json` is one file per tag pushed and not yet closed, with the endpoints
that took the push (`{ at, conversationId, endpoints }`, 24 hours, 500 at most). A close is sent only
when something it names is there, only to the devices that took that tag (a phone the push was held
back from, or that refused it, is not sent one), and then clears the entry, so looking at the desktop
chat ten times sends one close, not ten. A second push under a tag, the delayed wave included, adds
its devices and never replaces a newer entry's time. It is one file per tag because the writers (the
escalation service, dispatch's children, routine-notify, watch-mcp, the detached delayed waves) share
no lock, and one shared file lost a writer's entry; a gate's close is also forced to every device, so
a lost entry cannot leave an answered question on a phone. `closed-tags.json` holds the close times the
delayed second wave reads (capped at 500, never dated after the host's clock): `escalate` skips a
held-back phone push when its tag or conversation was closed after the job was scheduled; a missed
write only lets a wave go out. A close newer than a notification never takes it down: the worker
leaves any whose `timestamp` is later than the close's `at`, so a close that arrives late spares the
message that came after it. The host's own `at` is on both sides, so clock skew between devices does
not matter.

**What Chrome does with a push that shows nothing, and the cost.** Read in Chromium's
`push_messaging_notification_manager.cc` on 2026-10-15: after the push event, Chromium counts the
notifications of the site that are visible. If there is none, and none of the site's tabs is visible, it
spends silent-push budget (a fully engaged site earns about six silent pushes a day, two each) and,
with none left, draws its own "this site has been updated in the background" notification, which is
closed again by the next real one. A placeholder that is shown and closed inside the push does not
help: it is the visible count after the event that is read, and the source says hiding a notification
is deliberately not counted. So the close shows nothing, and **the residual risk is that a close taking
down the last notification on a phone whose chat is not open can leave that generic notice**. The
ledger above is what keeps that to a close that had something to close; the reporting device is
spared; a device that shows another notification, or has the chat open and visible, is never affected.
WebKit is the opposite rule (it revokes a subscription after pushes that show nothing), so on it the
worker shows a silent placeholder and closes it at once (`isWebKit`; no device was in the loop to see
it). Firefox has a quota of silent pushes that a visit resets; not measured.

**Not covered.** A device that is offline when the close is sent keeps its notification (the push
service holds a close for the TTL, 10 minutes, and no longer). A notification pushed before this
shipped has no ledger entry and is not closed by a conversation or a tag. A device whose worker
has not updated yet (`sw-tenant-push.js` is served `no-store`, so a phone gets it on its next load
of the app) ignores a close and reports no click.

### Several users: whose devices a push reaches (LOR-637)

Describes the host side (the head's half is the next section). With several users (`docs/multi-user.md`) the push
state stays the same three flat files (`subscriptions.json`, `presence.json`, `close-requests/`), and every reader here
narrows them to one recipient: `pushToSubscribers`, `pushToEveryDevice`, the delayed second wave (`escalate`) and
`closeNotifications` in `packages/dispatch-mcp/librechat-say.mjs` take a `userId` and keep only the subscription entries
and presence entries stamped with it. An entry with no `userId` is the owner's (`access.ownerUserId`, else the one user
the inbox senders name), and so is a push with no `userId`. A push is never a broadcast: a push for one user reaches no
other user's device, however the presence of the other user looks, and the delayed wave, the sent-tags ledger and a
forced close stay inside the recipient too. `say` posts through the recipient's own `inbox.senders` entry (its token file
resolved like the render does) and refuses, naming the user, when the recipient has none; it never falls back to another
user's token. A close request file may carry `userId` (a short id of letters, digits and `._:@-`); one that names it only
reaches that user's devices and only claims that user's ledger entries, and one without it is limited to the devices the
ledger says took the push.

### Several users: the tenant routes and clients carry the signed-in user (LOR-637, LOR-638)

The head side of the section above (`docs/multi-user.md`, "Head side" items 2, 4 and 5). Every file below is TENANT-ONLY;
the identity is signed from `req.user` only (`services/tenantIdentity.js`), never read from a
body, a query or a tool argument.

- **Dispatch client** (`services/TenantDispatchClient.js`). Every function takes the `user` first (`listRuns(user)`,
  `runOutput(user, id, ...)`, `answerRun`, `requestHandoff`, `endHandoff`) and sends `identityHeaders(user, {aud:'dispatch'})` on
  every request. The one process-wide MCP session stays: the server keeps sessions in a plain `Map` bound to no identity
  (`packages/dispatch-mcp/server.mjs`), so what makes a call somebody's is the header on each request, `initialize` included.
  The retry-once on a 400 is unchanged and re-signs. With several users an unsignable user (no `ASSISTANT_IDENTITY_KEY`, no
  email) throws an error marked `unidentified`; nothing is sent.
- **Escalation client** (`services/TenantEscalationClient.js`): `resolveGate(user, ...)` and `gateLink(user, ...)` send
  `aud: 'escalation'` next to `x-browser-gate-key`, with the same fail-closed rule.
- **Routes.** `routes/tenantRuns.js` passes `req.user` to the clients (the "runs carry no owner" caveat is gone: the stream's
  "is this run listed" check is against the caller's own list, so another person's run is a 404). `routes/tenantBrowser.js`
  adds `aud: 'browser-live'` to the live service's `/live/stream` and `/live/picture/...` and passes the user to the handoff
  start and end (aud `dispatch`); nothing is cached per process. `services/tenantIdentityGuard.js` (`requireIdentity(aud)`)
  answers 401 before the handler when several users are on and the session cannot be signed.
- **Subscription streams end on a signal, for an update's drain (LOR-963).** The streams every open tab holds (`GET /api/tenant/inbox/stream`,
  `/api/tenant/browser/stream`, `/api/tenant/runs/:id/stream` and a subagent's `.../activity`) never end by themselves, so an update waiting for
  "no connection open" on the head it replaces waited its whole cap. Each registers itself in `services/tenantStreams.js` when it opens (and
  leaves when its response closes); on `SIGUSR2` the head ends every one with a normal end of response, logs one line with the count, and
  carries on serving. It writes its pid to `/tmp/librechat-head.pid` once it listens, because the container's PID 1 is not node and the updater
  signals it with `docker exec` (`docs/install.md`, "Updating, rolling back and the version", step 8). The chat answer stream is not registered: an answer being written is
  what the drain is for. The `machinesRemote.js` relays are not either: each is one request of a person's machine passed on, and the one live
  read it makes of the browser service ends by itself. Every client hook that holds one of these reconnects when the server ends it
  (`utils/sseClosed.ts`: `sse.js` reports a normal end only as a change to CLOSED, not as `error` or `abort`), the inbox replaying what it
  missed by `Last-Event-ID`.
- **Chat decision** (`services/browserGateNotify.js`, called from `controllers/agents/resume.js` with `user: req.user`): the report
  carries `aud: 'escalation'` of the answering person; the `userId` body field stays.
- **Closing notifications** (`routes/tenant.js`). With several users `notifications/seen` answers 404 unless the conversation is
  `req.user`'s (`db.getConvo(req.user.id, ...)`) and the request file carries `userId: req.user.id`; `notifications/handled`
  writes the `userId` of the subscription whose endpoint matches (the endpoint is the credential, the body names no user; an
  entry with none writes none). `isKnownEndpoint` became `knownSubscription`, returning the entry.
- **Memory page** (`services/tenantBank.js`, `services/memoryBrowser.js`, `routes/memoryBrowser.js`): `bankFor(access, user)`
  as `packages/core/memory-bank.mjs` (owner by email or `ownerUserId` keeps the bare identity, anyone else `<identity>-<id>`,
  an id outside `[a-z0-9-]{1,64}` is refused), applied to `{{ASSISTANT_USER_BANK}}` in `TENANT_MEMORY_URL` from
  `TENANT_ACCESS`. The source cache is keyed by bank too.
- **Tests.** `services/__tests__/tenantClients.spec.js` (two users, session reuse, retry, fail closed),
  `routes/__tests__/tenantMultiUserRoutes.spec.js` (runs, gates, stream 404, live headers, handoffs, 401),
  `routes/tenantCloseMulti.test.js`, `services/__tests__/tenantBank.spec.js` (cross-checked against the host's
  `memory-bank.mjs`), additions to `browserGateNotify.spec.js` and `memoryBrowser.spec.js`.
- **Upstream-owned files touched:** `api/server/controllers/agents/resume.js` (one line: `user: req.user`).

## Several users: identity on MCP calls, roles and the hook context (LOR-637, LOR-639)

The host half is `docs/multi-user.md`; this is what the head does, and which upstream files it touches.

- **The person is `req.user`, never an argument.** `api/server/services/tenantIdentity.js` signs (`x-assistant-identity`, 60 s,
  `ASSISTANT_IDENTITY_KEY`), `api/server/services/tenantAccess.js` reads `TENANT_ACCESS` (once per value) and resolves a
  role by the rule of `packages/core/capabilities.mjs` (`accessOf`: the owner and the admin role are everything, a member of a
  declared role holds its `grants`/`voices`/`connectors`, everyone else holds `member`; an empty list is every voice or
  connector). Its spec spawns node and compares every person, capability, voice and connector with `capabilities.mjs` and
  `scope.mjs` over the export `access-export.mjs` renders. With no readable `TENANT_ACCESS` nobody holds
  anything (fail closed). `canReachConnector` is `scope.mjs`'s `canReachServer`: a server in `serverOwners` is that email's
  alone, an administrator included.
- **Why the transport patch is where it is.** The rendered mounts carry `x-assistant-identity: "{{ASSISTANT_IDENTITY:<aud>}}"`
  and the memory mount's URL carries `{{ASSISTANT_USER_BANK}}`. Upstream already resolves per-user placeholders in a server's
  headers and URL on a *user* connection and refreshes the headers before each tool call (`setRequestHeaders`), so the two
  placeholders ride that mechanism instead of a second one: `utils/tenantPlaceholders.ts` (new) holds the pattern and one
  process-wide resolver that `api/server/services/tenantMcp.js` registers at startup, which also fills `{{ASSISTANT_USER_KEY}}` with the verified user's key (`userKeyOf`, lowercase 24-hex, the author tag of a group memory) (the HMAC and the bank name stay in
  `api/`, `packages/api` cannot import them); `processMCPEnv` calls it on the admin-authored template, before custom
  variables and profile fields, so neither can name or smuggle one, and never for a database-sourced or plugin server;
  `hasRuntimeContextPlaceholder` counts the pattern, so a server that carries it is user-scoped (never one shared
  connection that would sign for nobody). A connection outlives a 60 s token, and upstream's header refresh runs inside
  `callTool` only, after `getConnection`'s liveness `ping`, so a `ping` or a `tools/list` sent a minute after the last call
  would carry an expired value and the host's `401` would look like an authentication failure. So `MCPConnection` takes an optional
  `tenantHeaders` provider (built by `MCPConnectionFactory` from the raw config and the connection's user, only the id and
  email kept) and `getRequestHeaders()` merges it over the runtime headers on **every** request. Reconnecting per call was
  rejected: it costs a full initialize per tool call and loses the host session. Without a key or a usable session the identity
  placeholder is empty (the host refuses an unidentified call on a multi-user installation); a bank that cannot be named
  (no id, an id outside `[a-z0-9-]{1,64}` after lowercasing) leaves the placeholder in the URL, which the existing "Runtime
  URL still contains unresolved MCP placeholders" check refuses, so nothing lands in a bank called `{{ASSISTANT_USER_BANK}}`.
  `bankOf` follows `memory-bank.mjs` `bankFor` (spec cross-check): the owner, by email or `ownerUserId`, keeps the bare identity.
- **Voices.** The picker is `modelSpecs` (a voice is a spec whose `name` is the voice id and `preset.agent_id` its agent).
  `api/server/services/tenantVoices.js`: `/api/config` lists only the voices the role allows, and `tenantVoiceGate`, in the agents
  chat chain right after the agent access checks, answers 403 (`tenant_voice_forbidden`, it/en by `Accept-Language`) to a
  request naming a forbidden voice by `spec`, `agent_id` or `addedConvo.agent_id` (a scheduled run posts the agent with no
  spec). Not a voice: a voice's subagent, a person's own agent. Not covered: the API-key routes `/v1` and `/v1/responses`.
  **The voice picker switch (LOR-761).** A role's `voicePicker` (off by default, `canPickVoice` in `tenantAccess.js`) is answered by
  `/api/config` as `voicePicker`; with it off, `filterModelSpecs` marks the person's start voice (`startVoice`: the `softDefault` spec the
  role holds, else the first it holds) `default: true`, which `getDefaultModelSpec` returns ahead of the last conversation's spec, and the
  client hides the header picker (`ModelSelector.tsx`), the `@` mention of a voice (`useMentions.ts`) and a `?spec=` link
  (`ChatRoute.tsx`). The gate is `createVoiceGate(getConvo)` (async; `tenantVoiceGate` is it over the head's `getConvo`): with the picker
  off it answers 403 `tenant_voice_picker_off` to a request that starts a new conversation (no `conversationId`, or `new`) on a voice
  other than the start voice, and lets a request through whose voices are all the stored conversation's own (read only when a non-start
  voice is named; a failing lookup refuses). It refuses and does not move the request to the default voice. **A routine the head's
  scheduler fires is let through**: the fire is a loopback POST carrying the signed trigger identity (`req._isAgentTrigger`, a JWT scope
  verified in `routes/agents/index.js`) and a schedule occurrence (`req._isScheduledFire`, set only from that), which no body or header can
  set, so a routine already on another voice keeps running; an interactive chat is judged as above. Where a routine is saved,
  `tenantScheduleVoiceGate` (`createScheduleVoiceGate`, on `POST /api/schedules` and `PATCH /api/schedules/:id`) refuses a voice other
  than the start voice for a person with the picker off (a routine that already has the voice, an edit that names no agent and an agent that is
  no voice pass), and the schedule form (`ScheduleFormPanel.tsx`) offers only the start voice. A favourite that points to another voice is not
  drawn (`Nav/Favorites/voiceFavorites.ts`, `PinnedSection.tsx`); the stored favourites and their order are untouched (the order is merged,
  never pruned, while one is hidden), so turning the picker on restores them. Specs: `tenantVoices.spec.js`, `tenantVoices.scheduled.spec.js`,
  `tenantAccess.spec.js` (cross-check), `config.spec.js`, `ModelSelector.voicePicker.spec.tsx`, `PinnedSection.spec.tsx`,
  `voiceFavorites.test.ts`.
- **Connectors.** `/api/mcp/tools` and `/api/mcp/servers` list only reachable servers (`reachableServers`); the tool
  definitions loader drops the keys of an unreachable server before the model is shown them (`keepReachableMcpTools`, so it
  never even connects); and execution gets `Tool X not found` for them through the existing hold check
  (`keepHeldMcpTools` takes `canReachServer`, always reads the server lists and refuses every MCP name when that read fails).
  A role with an explicit `connectors` list therefore also loses a server it does not name that is not a tenant server (a
  user-added one), by design. An agent whose every MCP tool is unreachable gets the existing "none are available" error.
- **Settings.** `/api/config` carries `settingsAccess: { read, write, credentials, users }`, each from `can()`
  (`TStartupConfig.settingsAccess`); The Settings routes are not here.
- **The hook context** (`ToolApprovalHookContext.userEmail`, filled from `req.user.email` in `client.js` and `run.ts`) is what
  `packages/browser-guard/chat-approval-hook.mjs` signs the escalation call with.
- **Upstream files touched, each line marked `TENANT-ONLY`:** `packages/api/src/utils/env.ts` (one call and an import),
  `utils/index.ts` (export), `mcp/utils.ts` (pattern in `hasRuntimeContextPlaceholder`), `mcp/connection.ts` (`tenantHeaders`
  param, field, `getRequestHeaders`), `mcp/MCPConnectionFactory.ts` (field, constructor, three constructions),
  `agents/hitl/hooks.ts`, `agents/run.ts` and `api/server/controllers/agents/client.js` (`userEmail`),
  `api/server/index.js` (one registration line), `routes/agents/chat.js` (the gate), `routes/config.js` (`modelSpecs`,
  `settingsAccess`, `voicePicker`), `controllers/mcp.js` (two `reachableServers`), `services/ToolService.js` and `services/mcpToolHold.js`
  (connector filter and hold), `services/Endpoints/agents/initialize.js` (one `addReachNote` call: with several users the run's
  instructions say which services this person reaches, `services/tenantReach.js`, LOR-697; one `resolveTurnModel` call and one `addModelNote`
  call: the model a conversation or a project picked, checked at execution against what the Settings service says that person was granted (`GET /v1/accounts/choices`, asked once per turn by `services/tenantChoices.js`, no cache, an unreachable service grants nothing; a reference `p/m#account` needs that exact account, an old `p/m` any account holding the model; the picked account goes to `subscriptionFetch` as `req.user.subscriptionAccount` for the turn), `services/tenantModel.js`, LOR-703/LOR-835; the override sets `model_parameters.web_search` from the target provider's kind, so a model that searches the web itself keeps doing so across providers, LOR-721),
  `routes/convos.js` (`PUT /:conversationId/model-override`, 403 `model_not_allowed` for a model the person was not granted), `routes/projects.js` (the model check handed to the handlers, which await it),
  `controllers/agents/client.js` (`modelOverride` in the saved options; the title and the activity labels read `withoutModelOverride`),
  `packages/data-provider/src/config.ts` (`settingsAccess` type, `modelChoices`, the service's groups for the person; `allowedModels` and `tenantAccess.modelsOf` are gone).
- **A merge of upstream must keep** `processMCPEnv` resolving before `customUserVars` and for non-database sources only, the
  `tenantHeaders` merge in `getRequestHeaders`, the order of `tenantVoiceGate` ahead of `buildEndpointOption`, and
  `keepHeldMcpTools`'s `canReachServer`. Specs: `services/__tests__/tenant{Access,Mcp,Voices,Connectors,Reach}.spec.js`,
  `utils/tenantPlaceholders.spec.ts`, `mcp/__tests__/tenantIdentity.integration.test.ts` (a real connection against an
  in-process MCP server), `MCPConnectionFactory.tenant.test.ts`, and the cases added to `config.spec.js`, `MCPManager.test.ts`,
  `client.test.js`, `hooks.spec.ts`, `chat.contentFilter.spec.js`.

## Reinitialize is a retry (LOR-799)

`POST /api/mcp/:serverName/reinitialize` clears the connection layer's circuit breaker for that server before it connects (`MCPConnection.clearCooldown(serverName)` in `api/server/routes/mcp.js`, after the
404 for a server that is not configured). The breaker (`packages/api/src/mcp/connection.ts`) is one static map in the process, keyed by server name: failed rounds inside two minutes back it
off for 30 s, doubling to five minutes, and it is not told when the server comes back. A server that was not ready when the head started, or while a catalog read asked for it, left the breaker
open; the reinitialize that came after the server was healthy was refused by it ("is still unreachable", the re-inspection of the start-up stub failing with it), and every further attempt
deepened the backoff, until the head was restarted. Measured 2026-11-02 in a throwaway install, with the real Google Workspace image stopped while the head started and started again once the head was up: two reinitializes 11 s apart,
the first when its healthcheck passed, answered `unreachable` and the third connected 24 s in; with the one line, the first one connected in 1 s. `forceNew` already cleared it for a chat turn's connection; the route did not.

The catalog read (`GET /api/mcp/tools`) keeps its own backoff, five minutes after a failed passive discovery (`DEFAULT_RECOVERY_POLICY.discoveryBackoffMs` in `catalog/recovery.ts`), which is why the
agent sync asks for a reinitialize when the list is empty (`packages/core/head-tools.mjs`) rather than waiting for the list to fill. A merge of upstream must keep the call before `reinitMCPServer`
(it is also before the re-inspection `resolveMCPReinitializeConfig` does inside it). Spec: `api/server/routes/__tests__/mcp.spec.js`, "clears the server circuit breaker before it reconnects".

## Which conversation a run reports back into (LOR-336)

The second tenant change, and the only one so far that patches an upstream file in place
rather than adding a new one: four lines in `packages/api/src/mcp/MCPManager.ts`, right where
`tools/call` is sent. They put the current conversation id in the call's `_meta` as
`librechat/conversationId`, **for loopback servers only**.

Two things that makes possible, both of which used to go to "the most recently updated
conversation" instead: a worker's `tell_owner` lands in the thread the work was asked for
in, and so does the end-of-run announcement, which can arrive an hour and several
conversations later. The dispatch server records it with the run
(`~/.local/state/agent-pickup/runs/<slug>.json`, field `conversationId`) and hands it back to
`POST /api/tenant/inbox`.

**Loopback only is the point, not a shortcut.** `mcp.linear.app`, a hosted notetaker's API and every
other remote server has no business being told which conversation is open; the check is on the
configured `url`, so a server that is not on this box never receives the field.

**The obvious config-level way does not work, and its failure is quiet.** LibreChat already
resolves `{{LIBRECHAT_BODY_CONVERSATIONID}}` inside a server's `headers`
(`ALLOWED_BODY_FIELDS` in `packages/api/src/utils/env.ts`), so one line in `librechat.yaml`
looks like the whole job. Measured 2026-09-14: it works, and it also makes the server
**request-scoped**, meaning its connection is built per request and never at startup. The
startup log then reads `[MCP][dispatch] Tools: undefined`, `/api/mcp/tools` does not list it,
and `sync-agents.mjs` aborts with "dispatch exposes no tools after three attempts" (its own
guard, which exists so a sync cannot silently strip an agent's tools). The tools keep working
in the meantime, so nothing looks broken until the next sync. `librechat.yaml` carries that
note where the header would have gone.

**Cost of the in-place patch**: an upstream bump can conflict here, unlike a new file under
`tenant/`. It is four lines around an unchanged `connection!.client.request(...)` call, marked
`TENANT-ONLY` so `pre-push` refuses to carry it onto a `pr/*` branch.

## Which voice is calling a memory server (LOR-934)

A person's archive is mounted **once**: one `memory: personal` server, mounted by the chat voice and by every client voice. What tells the
memory gate to tag a client voice's writes `client:<slug>` is not a second mount but the agent whose tool is running, which the head puts in the call itself.
Placeholders could not do it: LibreChat's header placeholders (`{{LIBRECHAT_USER_*}}`, `{{LIBRECHAT_BODY_*}}`, `ALLOWED_BODY_FIELDS` in `packages/api/src/utils/env.ts`)
are resolved per **connection**, and one connection serves a person's every voice (the connection is per user and server, not per agent); the request body names the
agent of the chat, not the agent a subagent's tool belongs to. So the patch is the same one as the conversation id above, extended by one field:

- `api/app/clients/tools/util/handleTools.js` passes the loaded tool's own `agent.id` into the MCP load context (`agentId`); it is the id of the agent the tool was **loaded for**, which for a
  subagent or a handoff is that agent's, not the chat's. `api/server/services/MCP.js` (`createMCPTools`, `createMCPTool`, `createToolInstance`) carries it to `mcpManager.callTool({ agentId })`.
- `packages/api/src/mcp/MCPManager.ts` puts it in the `tools/call` `params._meta` as `assistant/agentId`, next to `librechat/conversationId`, **for loopback servers only** (the gate is loopback; a remote
  server is never told which agent runs). It is set from the tool's own context and never from `toolArguments`, so nothing the model writes can reach it (the model's arguments are `params.arguments`; `_meta` is the head's).
  Marked `TENANT-ONLY`.
- The gate (`packages/memory/gate.mjs`, `voice-tags.mjs`) reads it only from a call made with the head's key, removes it before forwarding, maps the agent to a voice with the voice -> agent
  map the agent sync writes (`<state>/agents.json`; the compose install mounts that file into the gate's container, `ASSISTANT_AGENTS_FILE`) and the voice to its tags with the tenant file
  (`voices[].client`). Both files are read again when they change. An agent the map does not know, in a tenant that has a client voice, may read but not write: a refusal, never a guess.

The mapping lives with the gate on purpose: the head's `TENANT_VOICE_AGENTS` env (LOR-920) is written at render time and goes stale for a voice the sync creates after it, which for a skill is
a delay and for a client's tag would be a write stored untagged. Not covered: the Agents API routes `/v1` and `/v1/responses` (`packages/api/src/agents/openai/service.ts`) call MCP
tools without an `agentId`, so a write through them carries no voice's tags (an API-key caller is not a voice of the picker). Spec: `packages/memory/gate.test.mjs`,
`voice-tags.test.mjs`.

## The tasks tray: dispatched tasks live on the composer (2026-10-15, LOR-597)

The run panel LOR-334 drew under the message that started a run (`TenantRunPanel.tsx`) is gone. The owner chose option A of two
drawn options on 2026-10-15 (`docs/design/DECISIONS.md`; brief `docs/design/brief-tasks-tray.md`): a pill on the composer's top
edge that opens a bottom sheet under 768px and a right-hand drawer from there up, so a task is one tap away in any conversation
and does not scroll away with the thread. One commit on branch `lor-597-tasks-tray`, on top of `lor-598-answer-from-head` (it
reads that branch's `useTenantRuns` and `useTenantRunActions`). Tenant-only files, and one line each in three upstream ones.

- **`client/src/components/Chat/Input/TenantTasksTray/`.** `TenantTasksTray.tsx` (pill and live region; since 2026-10-20 the list
  is `TasksPanel.tsx` in the right panel slot, see "The right panel slot" below, and the sheet and drawer described in this
  section are the slot's), `TaskDetail.tsx` (what opens in place under a selected row: the question band, the
  report once it ended, the log, and the link to the conversation that started it), `TaskQuestion.tsx` (the band),
  `TaskLog.tsx` (the old panel's log, moved: scrollback in full, follows while at the bottom, "Back to live", the connecting,
  reconnecting, lost and no-longer-available badges), `taskModel.ts` (order, counts, option colours, the `?task=` parser; pure) and `trayBus.ts` (the window event a message's reference sends). Mounted once, in `ChatForm.tsx`'s primary
  composer (`index === 0`), against the `relative` block around the composer surface.
- **What the pill counts.** "N running" is every task not ended, a waiting one included; "M need you" is the waiting ones.
  With nothing live it says how many ended and were not opened yet (until they are, for seven days: "Clearing a finished task"
  below); it does not exist when nothing is live and nothing ended unseen. "Seen" is the run's own mark, per person, the same on
  every device (LOR-675); it used to be a set in `localStorage` (`tenant-tasks:seen`).
- **The list.** Waiting first (asked longest ago on top), then running (newest start first), then what ended and was not
  opened or cleared, as `useTenantRuns` returns it. The first row is selected when the sheet opens from the pill; one row is open at a
  time and a second tap closes it. Elapsed times refresh every 30 seconds while the sheet is open.
- **The question band.** A worker's question: its options by position, or a free-text reply when it has none (a gate takes no
  free text). A gate: its options, only when `gate.headResolvable`; otherwise the band says to answer from the notification. A
  handoff: "Open the screen" plus its options. A password request: nothing to press, it is typed on the form its push opens (the head never hands that link out, LOR-598). A button is the head's green submit when
  its label is a recognised yes, an outlined `text-destructive` when it is a recognised no and neutral otherwise (the rule of the retired decision page, kept in `taskModel.ts`). A refusal
  (`TenantRunActionError`) says why in words and leaves the buttons usable. After an answer lands the buttons stay off for 4
  seconds, until the 3-second poll has dropped the question (a second tap would otherwise send a second answer); opening a
  screen leaves them on. The band is keyed by its question, so a run's second question starts with an empty reply.
- **Opening it on a task.** `?task=<identifier>` on a conversation URL (what the push for a worker's question opens,
  `/c/<conversation>?task=<run>`) is read once and dropped from the address with `replace`, the other parameters kept; an
  identifier that does not match `^[A-Za-z0-9._-]{1,64}$` is ignored. A message keeps one line, "Task LOR-597 · open"
  (`TenantRunReference.tsx`, only on the run's first message, found by the anchor hook `useTenantRunAnchorId`, and only while
  the tray lists the run), whose tap sends `tenant-tasks:open` on `window`; the tray listens for it.
- **Motion and accessibility.** Slide of about 200ms, the pill's count change and its one pulse, all behind `motion-safe:`: with
  `prefers-reduced-motion: reduce` the sheet is simply there. The dialog is Radix's (focus trapped, Escape closes); it has no
  trigger, so focus goes back to the pill by hand, or to the composer (`#prompt-textarea`) when the pill went with the last
  task they had not seen. The pill is a real button with an `aria-label` naming the counts; a polite live region says "A task
  needs you" when the waiting count rises (the first count the loaded list has is a baseline, not news; the region is outside
  the dialog, so Radix hides it while the sheet is open).
- **Only where there is a dispatch layer.** `/api/config` carries `dispatchEnabled` (`TENANT_DISPATCH_ENABLED=true`, rendered
  from `features.dispatch`, `docs/tenants.md`), a field of `TStartupConfig` in the pattern of `memoryBrowserEnabled`. Without
  it the run index query is disabled (`useTenantRunsIndex`): no poll of `/api/tenant/runs`, no pill, no reference, so a tenant
  with no dispatch (a client tenant) never asks. Times are formatted by `Intl` in the head's language, 24-hour in Italian.
- **Known limit.** A reply typed and not sent is lost when the sheet closes.
- **Tests.** `TenantTasksTray/__tests__/taskModel.spec.ts` and `TenantTasksTray.spec.tsx` (counts and visibility, the deep
  link, the reference, every kind of question, the refusals, the report, the log's states).
- **Rendered.** `~/.cache/renders/lor-597/` (not committed): the pill, the sheet with a waiting, a running and a finished
  task, and the drawer, at 390 and 1440, light and dark, axe at each viewport and theme. They were drawn by a throwaway Vite
  harness with fixture runs, not by the live head.
- **A merge of upstream must keep** the `<TenantTasksTray />` line in `ChatForm.tsx`, the `TenantRunReference` swap in
  `MessageRender.tsx` and `ContentRender.tsx` (both now in `packages/chat/src/components/messages/`), and the `com_ui_tenant_task_*` keys in `en` and `it`.

### Helpers, the agent's plan and its own question (LOR-1116, LOR-1117)

The transcript shows the helpers the agent started above the log (`HelperList.tsx`: kind, what it does, cost, state, result, and `Scrivi` / `Ferma` per helper) and, in the waiting band (`TaskQuestion.tsx`), the agent's plan (`PlanGate`: read it, `Approva il piano` or `Chiedi modifiche` with words) and its own question (`AskGate`: the form drawn natively from `askForm.ts`, with a free-text "Altro" and the form's own limits checked before it is sent). The plan and the form are read from the gate on demand and answered through `POST /api/tenant/runs/:id/gate/:gateId/form|answer`; `person`, `plan.proposed` and `ask` events are rows of the log. `docs/servers/dispatch.md`, "What the person sees and says while the agent works".

### Stop, write to and retry an agent, and review what it changed (LOR-1050, LOR-1051)

The agent panel's transcript (`components/Chat/Agents/RunTranscript.tsx`) ends with a row of named controls, each shown only when it applies (`RunControls.tsx`): `Ferma l'incarico`
(a red outline, one tap, no dialog) and `Scrivi all'agente` (opens a one-line field, Enter sends) while the agent works or waits, `Riprova` when it failed. They call
`POST /api/tenant/runs/:id/stop`, `/message` and `/retry` (`api/server/routes/tenantRuns.js`), which act as the signed-in session on its own run through dispatch's `/head`
surface (`docs/servers/dispatch.md`, "Stopping, writing to and retrying a run"); the model has no route to them. A retry opens the new assignment in the panel. An assignment that ended
opens with an outcome card (`RunOutcome.tsx`) above the log: how it went as colour, icon and words, its time and cost, the agent's own summary and its files, `Rivedi le modifiche`
(`RunChanges.tsx`: the whole branch's diff by file, from `GET /api/tenant/runs/:id/changes`, or the agent's own recorded edits when git can no longer read the branch) and its pull request
with its state and `Apri la PR`; a research shows its report rendered with `Copia` and `Continua da qui`, which writes the report into the composer and sends nothing.
LibreChat's own tray in the header is named `Strumenti in background` and stays apart from the agent pills.

### Clearing a finished task, live on every device (LOR-675)

An ended task used to stay in the pill and the list for 24 hours, and "seen" was a set in each browser's `localStorage`, so
a task opened on the desktop was still new on the phone. Now it is the run's own record, per person: dispatch keeps
`seenAt` and `dismissedAt` on it (`docs/servers/dispatch.md`, "Clearing a finished run"), and the head only relays.

- **Routes** (`api/server/routes/tenantRuns.js`, behind the session and the signed identity, not behind
  `answerFromHead`): `POST /api/tenant/runs/:id/seen` (opened), `POST /api/tenant/runs/:id/dismiss` (cleared) and `POST
  /api/tenant/runs/dismiss-finished` ("clear all finished"). They call dispatch's `head_clear_run` and `head_clear_finished_runs` as the
  signed-in user (`TenantDispatchClient.js`), so another person's run is a 404; a run still going is a 409.
- **Live.** A call that changed something publishes `runs` on the in-process bus (`api/server/services/tenantEvents.js`, shared
  with the inbox) and `GET /api/tenant/inbox/stream` writes it as an SSE event named `runs` to that user's streams only. The
  event carries no run data: `useTenantInbox` invalidates the run list and the client refetches its own, which dispatch scopes to
  the signed identity. Nothing polls for it; a missed event is repaired by the refetch the stream's `open` does and by the
  list's own interval (3 s with a run going, 10 s otherwise).
- **The hook.** `useTenantRuns(held?)` returns `recent` without ended runs that are opened or cleared, keeps an ended run
  nobody opened for seven days (20 at most), and adds `markRunSeen(id)`, `dismissRun(id)` and `dismissFinished()`. Each
  updates the cached list first, so the tray reacts to the tap, and refetches on a failure. `held` is the run on screen: it stays
  in `recent` with `seen: true` so its detail does not vanish the moment it is marked. `TenantRun.seen` is true only for it,
  and the pill counts `recent` runs that are not `seen` (`summarizeTasks`).
- **Migration.** The first list a head loads turns the old `tenant-tasks:seen` keys that still match an ended run into `/seen`
  calls and removes the key (kept, to retry, when one fails). `taskModel.ts` no longer has the set.
- **A run's note and the conversation (LOR-671).** `POST /api/tenant/inbox` takes the `run` a note comes from. A run's note
  is only written into the run's own conversation: with none (or a deleted one) nothing is saved, the person's devices are told
  their list changed, and the answer is `{ run, conversationId: null, inTasks: true }`; its push opens `/c/new?task=<run>`.
  A post with no `run` keeps the old fallback to the most recently touched conversation. `api/server/routes/__tests__/tenantRunsSync.spec.js`.

### The keyboard never covers the composer (LOR-677)

A browser tab on Android 16 (Chrome 152) does not resize the layout viewport for the keyboard whatever
`interactive-widget=resizes-content` says (measured 2026-10-20 on the emulator: the composer's attach and send buttons were under
Gboard), and the owner's own phone showed the cut in the installed app. `client/src/hooks/useKeyboardInset.ts`, mounted in
`routes/Root.tsx`, follows `window.visualViewport` instead, which is true in every mode: while a text field is focused and the
visible part is more than 120 px shorter than the page was before, it sets `--app-height` (the root's height, instead of
`100dvh`), `--app-top` (how far the visible part is panned) and `--keyboard-safe-bottom: 0px` on `<html>`, and removes them when the
keyboard goes. `.pwa-bottom-inset` (`mobile.css`) reads `--keyboard-safe-bottom` before `env(safe-area-inset-bottom)`, so the
gesture bar's inset, which sits under the keyboard, is not counted twice. A desktop, or a phone with no keyboard up, runs on `100dvh`
as before. The viewport meta is unchanged: in a browser that does honour `resizes-content` the two agree.
## The right panel slot: browser and tasks in one frame (2026-10-20, LOR-676, LOR-678, LOR-679)

One slot at the right of the chat holds at most one panel, the browser's or the tasks'. It replaces the browser panel's own column,
drawer and sheet (`BrowserPanel.tsx`, `BrowserPanelSlot.tsx`) and the tasks tray's Radix sheet and drawer: both are now bodies in one
shell. The design record is `docs/design/DECISIONS.md` (2026-10-20) and `docs/design/brief-right-panels.md`.

- **`client/src/components/RightPanel/`.** `RightPanelShell.tsx` (the frame: header with title and close, a column that opens by width
  on the left sidebar's easing and duration from `UnifiedSidebar/constants`, a drawer where the chat would drop under 560px, a bottom
  sheet under 768px with a grab handle that drags down to close; the 4px drag handle on the left edge is the sidebar's, mirrored, a
  `separator` with `aria-valuenow`, arrows move 20px (80 with Shift), Home and End go to the ends, a double click resets),
  `RightPanelHost.tsx` (the one reader of `rightPanel`, the deep links and the window events; it keeps the frame mounted while it
  plays its exit, `usePresence.ts`), `RightPanelContext.tsx` (how the open panel sits, and each panel's width, kept per panel in
  `localStorage` as `rightPanel:width:<panel>`), `rightPanelModel.ts` (pure: widths, bounds, the deep-link parser),
  `rightPanelBus.ts` (`openRightPanel`, `openBrowserControl(profile)`), `PanelSkeleton.tsx`, `useExitingItems.ts` (a row that left the
  list stays for its collapse) and `useDeepLinkRedirect.ts`.
- **One panel at a time** is one Recoil atom, `store.rightPanel` (`'browser' | 'tasks' | null`, `store/rightPanel.ts`); opening one
  closes the other by construction. The browser column is remembered open on a desktop wide enough for it (the `browserPanelExpanded`
  key the browser panel always used, which `store.browserPanelOpen` held and is gone), and not remembered into a window that cannot
  hold it; the tasks panel is never remembered.
- **Every way in is at the right.** The header's toggle (`BrowserPanelToggle.tsx`, the last child of the header's right group: a
  globe icon on every layout (LOR-969), the label on a desktop, a live dot and the tab count while the panel is open, a tooltip,
  `aria-expanded` and `aria-controls`) and the composer's tasks chip (`TenantTasksTray.tsx`, which is now the chip alone).
- **Deep links** (read once by the host, then dropped from the address with `replace`): `?browser=<profile>` opens the browser panel on
  a profile by its mount name or its host name, `&control=1` also on its screen view, `&ask=<gate>` on that question; `?ask=<gate>`
  alone is a question that belongs to no profile and opens the tasks panel; `?task=<run>` opens the tasks panel on that run. On a
  route with no chat beside it (a page, the settings) `useDeepLinkRedirect` carries the link to `/c/new`, in `routes/Root.tsx`.
- **The tasks panel** is `Input/TenantTasksTray/TasksPanel.tsx`: sections (needs you, running, finished), a clear control on a
  finished row and one that clears them all (`dismissRun`, `dismissFinished`), a row that appears fades in and one that goes
  collapses, a guided empty state, a skeleton while it loads and a retry when the server is unreachable.
- **A merge of upstream must keep** the `RightPanelProvider` and `RightPanelHost` lines in `Presentation.tsx`, the toggle in
  `Header.tsx`, the `useDeepLinkRedirect` line in `Root.tsx` and the `rightPanel` entry in `store/index.ts`.
- **Tests.** `RightPanel/__tests__/` (the model: bounds, persisted width, deep-link parsing; the shell: open and close, one panel at
  a time, the handle by keyboard and pointer, the sheet's drag, Escape), `BrowserPanel/__tests__/` and
  `TenantTasksTray/__tests__/`.

## One page shell and one loading language for the product's pages (2026-10-21, LOR-692, LOR-693, LOR-694)

Tenant-only files; upstream's own pages (skills, prompts, the agents marketplace, search) are not drawn by them.

- **`client/src/components/PageShell/`.** `PageShell` draws every full page the product owns: Settings, Artifacts (the list and
  one artifact), Memory, the approval ledger, Insights and Projects. One header (a sticky bar, 56px on a phone and 64px from 768px,
  the title at `text-lg` then `text-xl`, semibold, **no icon**), an optional meta chip after the title, optional actions at the far
  end, and one frame (`PAGE_FRAME`: centred, `max-w-7xl`, `px-4` then `px-6`) that the header and the body share, so the title and the
  body's left edge are at the same x on every page, with the left sidebar collapsed or open. The body is `reading` (`max-w-3xl`,
  left aligned) or `wide` (the whole frame, for a table, a dashboard or Settings' list and area); `bleed` gives a page its own body
  with no padding (one artifact's frame) and `footer` pins a band under the body (Settings' staged changes). On a phone the
  header's leading control is the sidebar's button, or the page's own (Settings' back arrow, an artifact's way back), 44px to hit;
  from 768px a page's way back, if it has one, is an action. The main element keeps `scrollbar-gutter: stable`, so a short page and a
  long one do not move the frame by a scrollbar's width. Projects' list uses it; the project's own page keeps its layout and only
  the frame.
- **`client/src/components/Loading/`.** `Loading` is the one loader of a page, a panel or a card that waits (LOR-829, superseding
  the skeletons of LOR-693): the tenant mark's own open check (`packages/core/brand/avatar.mjs`, `drawCheck`) drawn stroke by
  stroke along its path and rubbed out from its start (the `mark-draw` keyframe in `tailwind.config.cjs`, `pathLength` 1, never a
  pulse of the whole mark), 56px, centred in the room it fills, alone (no skeleton, no spinner, no `children`), and one line in
  words that fades in after `LOADING_LATE_MS` (1s). Under `prefers-reduced-motion: reduce` the mark is whole and still and the
  line is the same. `InlineMark` is the same mark, small, for an action pending inside a button. There are no skeleton
  components any more: the stock `Skeleton` of `@librechat/client` is removed and its call sites render `Loading`. The stock
  `Spinner` (`packages/client/src/svgs/Spinner.tsx`) now is `MarkGlyph` (`packages/client/src/components/MarkGlyph.tsx`, the one source of the path;
  the `mark-draw` keyframe is in `packages/client/tailwind.preset.cjs`; `Spinner.css` is gone), with upstream's `tone` prop, so every upstream `<Spinner>` call site follows without an edit; a
  `<Spinner>` or `animate-spin` that stood for a section waiting is a `Loading`. Progress that is not a wait for content (upload
  rings, streaming cursors, an agent's 'working' dots) keeps its own form. A merge of upstream must turn any new `Skeleton`
  or `animate-spin` loader into `Loading`/`InlineMark`. LibreChat's own streaming indicators are untouched.
- **The toggles of a sheet.** Under 768px the right panels are bottom sheets, so the tasks chip's chevron points up instead of
  right. The browser toggle keeps its globe on every layout (LOR-969 replaced the bottom-sheet icons LOR-694 drew there).
- **A merge of upstream must keep** the shell in the pages above (`Projects/ProjectsView.tsx` is upstream's file: its
  `ProjectsNavBar` is gone and the page is `PageShell`).

## The Italian locale review (LOR-380/381)

Not every change on `product` is tenant-specific. `client/src/locales/it/translation.json`
only exists on this fork (upstream manages locales through Locize, not through the repo), so a
real content fix to it has nowhere else to live yet, even though it is true for every tenant
using this fork and not for one deployment. `docs/i18n.md` is the full account; the commits are
`147040a25` (the full review, 609 missing keys filled), `48342c68a` (a shorter label for the
message font size, it clipped at 390px) and `c729874f0` (five values Locize's QA flagged on
import, written the day the review went to Locize as 704 proposals, `docs/i18n.md`, "Submitting
upstream").

The change is in this clone only because upstream does not have it yet, and it goes the day
upstream's own Locize project carries a native Italian review. Nothing marks it: it is an
ordinary commit, and the place a merge of upstream would show a conflict if upstream ever
touched that file.

## Refusing at execution a tool the agent does not hold (2026-10-05, LOR-559, LOR-517)

The gap: a voice's mount list and `deny` list only decided which tools the model was shown.
`loadToolsForExecution` resolved any `<tool>_mcp_<server>` name the model returned against every
configured server, so a chat agent that did not list `drop_note_mcp_double` still ran it, and a
call to a server the voice does not mount (`read_secret_mcp_vault`) ran too. Only `approval.deny`
and the approval card refused at call time. The fix (commit `99ce5d9c0`) adds `api/server/services/mcpToolHold.js`, wired into
`loadToolsForExecution`.

- **The hold check** keeps only the MCP names the executing agent holds: a key in its own tool
  list, a whole-server entry (`sys__all__sys_mcp_<server>`) for the server the key resolves to,
  or a name in the registry of definitions it loaded (which includes deferred tools
  `tool_search` can surface). Names are resolved with the loader's own helper
  (`api/server/services/mcpKeyServers.js`, shared with `handleTools.js` on purpose), so a server
  named `<prefix>_mcp_<held server>` or a user-owned server needing normalizing resolves exactly
  as at load. Each agent is judged by its own context, so a subagent keeps its own set.
- **A per-batch `updatedAt` re-check** re-reads the agent, so a tool its voice lost mid-turn is
  refused on the next batch too (LOR-517).
- **What the model sees**: the existing `Tool X not found` error. The running turn is not
  aborted; the model is told and carries on.
- **No approval card for a name nobody holds (LOR-1130).** The approval policy asks about any name it
  does not match, so a call to a name no agent holds (a model naming `mcp__<word>_<word>__web_search`, the alias the
  subscription proxy gives a tool it could not map back) used to pause the run for the owner, and then failed here. In
  `buildHITLRunWiring` (`packages/api/src/agents/hitl/unknownTool.ts`) a `PreToolUse` hook now answers `deny` at once
  for a name that looks like an MCP tool (the `_mcp_` key delimiter or an `mcp__` prefix) and that no agent of the run
  holds: its tools, its definitions and registry (deferred tools included), the other spelling of an aliased tool, the
  eager subagents and each lazy subagent once it resolves (`addResolvedAgent`). The model reads, as the tool result, that
  no such tool exists and, when a held name equals, starts with or ends with the name minus the proxy prefix (case, `_`
  and `-` ignored) or is a few edits away, which one it probably meant. A held tool keeps the decision the policy
  gives it. The hook abstains, so the call goes to the policy as before, for a name that does not look like an MCP tool
  (built-ins are never refused, so no list of them is kept), for a call from an agent the run has not seen (a lazy
  subagent still unresolved), and when an agent mounts a whole server by marker. Spec: `hitl/unknownTool.spec.ts`.
- **Failure behaviour**: if the re-check read fails, only that batch's MCP names are refused.
  Non-MCP and action tools are untouched.
- **Not covered**: the Assistants `processRequiredActions` path. It is unreachable while only
  the anthropic endpoint is configured.
- **Each upstream merge must keep `mcpKeyServers.js` in step with `handleTools.js`**: the hold check
  and the loader must split names identically, or the check refuses what the loader would run
  (or the reverse).

## A tool's image stays in the model's view for the rest of the run (2026-12-02, LOR-1129)

The gap: on an Anthropic-like provider, the agents SDK folds a tool's artifact content (the image of an MCP
screenshot) into the ToolMessage only for the batch that answers the latest AI message
(`projectAnthropicArtifactContent`, called by the Graph before a model request whose last message is a
ToolMessage). The step after that, the ToolMessage shows only its text ("Took a screenshot...") and the model has
lost the page it was looking at, so a browsing run keeps taking the same screenshot again.

The fix is `packages/api/src/agents/runImages.ts`, installed by `createRun` before `Run.create`. The Graph reads
`projectAnthropicArtifactContent` from the exports object of the SDK's CJS `dist/cjs/messages/core.cjs` on every
call (the build the head loads, since `@librechat/api` is a CJS bundle that requires `@librechat/agents`), so the
module replaces that export with a wrapper around the original. Nothing on disk changes.

- **What stays**: every image a tool returned in the current run (the tool batches after the last human message).
  For each earlier batch that carried an image, the wrapper calls the SDK's own function on the messages up to that
  batch and splices the projected tool messages back, so what is projected, how it is bounded (`maxChars`) and how its
  provenance is stamped stay the SDK's. The stored messages are not changed: the artifact stays where
  `api/server/controllers/agents/callbacks.js` reads it for the attachment.
- **The bound**: the last six tool batches that carried an image, the latest one included
  (`RUN_IMAGE_BATCH_LIMIT`). A screenshot is a few thousand tokens at most, so six keep several steps of a page in view
  without letting a long run grow the request without end. The SDK drops the whole artifact projection, the latest
  image too, when it does not fit the context budget, so a bound also keeps that from happening early.
- **Not covered**: OpenAI-like and Google providers (the SDK's projection is kept), and images of earlier turns.
- **If the SDK moves it**: when the export is missing or not writable, `installRunImageRetention` logs one warning and
  leaves the SDK alone, and the image reaches the model for one step only. `runImages.spec.ts` reads the export from the
  module the Graph uses and drives a real `Run` with a scripted model, so an upgrade that moves the function fails the
  spec. Check it after every `@librechat/agents` bump.

## A file a tool hands back by link (2026-10-20, LOR-683)

The gap: workspace-mcp saves a download (`get_gmail_attachment_content`, `get_drive_file_download_url`, and `get_gmail_message_content`
with `full`) and answers with `Download URL: http://localhost:8771/attachments/<id>`, a link on a loopback address the model's
`web_fetch` refuses by design and the owner's phone cannot reach. The model could not read a contract it had just fetched.

A server that declares `fileLinks` (path prefixes, `tenant.yaml`'s `servers[].fileLinks`, rendered into `mcpServers.<name>.fileLinks`,
`docs/tenants.md`) gets that link turned into a file of the conversation. The pieces are `api/server/services/mcpFileLinks.js`,
one call in `createToolInstance._call` (`MCP.js`, after the approval note), a handler in `createToolEndCallback` (`callbacks.js`)
and the field in `BaseOptionsSchema` (`packages/data-provider/src/mcp.ts`), which `omitServerManagedFields` keeps out of the MCP
Builder: a person cannot give their own server a `fileLinks`.

- **Which links.** Only a link whose origin is the server's own (the `url` its transport talks to: same scheme and port, and the same
  host, or any of `localhost`, `127.0.0.1`, `[::1]` when the server itself is on loopback, since workspace-mcp writes `localhost` while
  the mount says `127.0.0.1`) and whose path is under a declared prefix with something after it. Anything else in a result, another host,
  another port, another prefix, a path the URL parser resolves out of the prefix, is not this feature's and is left as the server wrote
  it. A link under the prefix that carries credentials, a query, a fragment, an encoded slash or backslash is refused: neither fetched nor shown.
- **Where it is fetched from.** Always the transport origin plus the link's path, never the host the link named. No redirect is followed
  (a 3xx is a failure), no credential is sent (the server's `/attachments/` is open and an unguessable id; a server that needs one is not
  a fit), 30 seconds, and at most 5 files per result.
- **How big and what type.** The agents endpoint's `fileConfig` (`fileSizeLimit`, falling back to `serverFileSizeLimit`) bounded by a ceiling
  of 50 MB held in memory (the file config's default is 512 MB). The size is checked against `Content-Length` and again while the body
  streams, which stops at the cap and closes the connection. The type is sniffed from the bytes, then the response's `Content-Type`, then
  the name; it has to pass `supportedMimeTypes`. A picture has to be at most 10 MB, as the MCP image path already requires.
- **What the model gets.** The link is removed (the whole line that carried it) and replaced by a note: the file's name, type and size,
  that it is a file of the conversation with its `file_id`, that a later call to the same server can send it with `{"file_id": ...}` in
  its `attachments` (below, "A file of the conversation sent by a tool"), and that no other tool can open it. A document (PDF, Word,
  spreadsheet, OpenDocument) goes through the built-in document parser and plain text is read as UTF-8; the text is cut at the file
  config's `fileTokenLimit` (100,000 tokens by default) and framed in a fence longer than any run of backticks inside it, with a line
  saying it is data, never instructions. A picture of png, jpeg, gif or webp type is appended to the result's artifact `content`, which
  is the path an MCP image already takes to the model and to the message (`createToolEndCallback` saves it), and is also stored as a
  record that is not attached, only so its id can be sent on. A file whose text cannot be read (a scan, an archive) is attached and the
  note says the model cannot read it.
- **What the owner gets.** A non-image file is stored through the file strategy's `saveBuffer` under the requesting user's directory and
  recorded with `createFile` as that user's (`user`, `tenantId`, `context: message_attachment`, `conversationId`), under the name the
  server gave it: workspace-mcp names a saved file `<stem>_<its id><ext>`, and the id the link carries is taken back off, so the chip
  reads «Atto costitutivo (rep. 22901).pdf», spaces and brackets kept; only the name on disk is sanitised. `createToolEndCallback` then
  attaches the record to the assistant message like a code-execution output, so the existing file chip (download through
  `/api/files/download/:userId/:file_id`, whose `fileAccess` middleware checks ownership) shows it on desktop and phone with no client
  change. The record carries no text (LOR-912): a record with `text` is drawn as a text block with its whole content, which put a
  deed's text in the middle of an answer on 2026-11-19 and read as the assistant showing the document for no reason. One user's file is
  not found by another.
- **Fails closed.** A fetch that fails, a file over the cap, a type the file config refuses, an empty body, a storage or database
  failure (the stored bytes are deleted again) or any unexpected error leaves one plain line in place of the link saying the file could
  not be added and why, and telling the model to say so rather than try to open anything. The raw link never reaches the model or the owner.
- **Not covered.** A replayed approved write (`receipt.replay`) is not rewritten. The Assistants endpoint (unreachable here) gets the
  text only. The OpenAI-compatible and Open Responses callbacks do not attach the file (the record is stored, not shown). A server whose
  links carry its public origin rather than its transport's (the compose `gws` service, `WORKSPACE_EXTERNAL_URL`) is not covered by the
  origin rule and declares no `fileLinks`.
- **Specs.** `api/server/services/mcpFileLinks.spec.js` (origin lock, prefix lock, size cap by header and by stream, redirects, type,
  storage failure, the link never in the result, against a throwaway HTTP server), `MCP.fileLinks.wire.spec.js` (the real `createMCPTool`
  over a stub MCP server that links to files it serves), the attachment cases in `callbacks.spec.js` and `specs/mcp.spec.ts`.
- **A merge of upstream must keep** the `absorbFileLinks` call in `createToolInstance._call`, the `FILE_LINKS_ARTIFACT` block in
  `createToolEndCallback` (before the `artifact.content` branch, which returns), and `fileLinks` in `BaseOptionsSchema` and in
  `omitServerManagedFields`.

## A file a tool carries inline (2026-12-02, LOR-1140)

The gap: OpenWA 0.34.0 (the hosted WhatsApp gateway, `hosted: { kind: openwa }`) returns a message's media only inline.
`MessageHistory` and `MessageList` with `includeMedia: true` put `"media":{"mimetype":"application/pdf","filename":"...","data":"JVBERi0x..."}`
inside a JSON array wrapped as text (`UNTRUSTED EXTERNAL WHATSAPP CONTENT ...`, `<untrusted_whatsapp_data nonce="...">`), and above 32 KB
OpenWA sends it as an MCP `resource` with a base64 `text/plain` blob, which the head's parser inlines as `Received resource ... Resource
Text: <the framed text>`. On 2026-12-02 the model was handed 45 KB of base64 of an invoice PDF and could not read it, and the owner got no file.

A server whose config says `inlineFiles: true` has each such media object turned into a file of the conversation, through the
pipeline a file link already uses (above). `tenant.yaml` has no field for it: `render-librechat.mjs` (`buildServerEntry`) emits
`inlineFiles: true` for a server with `hosted.kind: openwa` and for no other. The pieces are `api/server/services/mcpInlineFiles.js`, one
call in `createToolInstance._call` (`MCP.js`, right after the `absorbFileLinks` step) and the field in `BaseOptionsSchema`
(`packages/data-provider/src/mcp.ts`), which `omitServerManagedFields` keeps out of the MCP Builder. `mcpFileLinks.js` exports what
both share: `takeBuffer` (the part of `takeOneFile` after the fetch: sniff the type, check it against the file config, a picture or a
document, store, note, text block) and `fileLimits`.

- **Which objects.** The JSON object that is the value of a `"media"` key and carries a non-empty base64 `data` string and a `mimetype`
  string, found by a brace and string aware scan and then `JSON.parse`d; anything that does not parse is skipped. Quotes inside a JSON
  string are escaped, so a message body cannot write a `"media"` key of its own. An `{ omitted, sizeBytes }` marker, a message without
  media, a `data` that is not base64 and a result with none of this are returned as they were (same array).
- **What the model gets.** The object is rewritten in place as valid JSON: every key the server sent but `data` (key order is not
  guaranteed and `filesize` may appear, both kept), and `file`, a note: the name, type and size, the `file_id`, and that its readable
  content follows the result. The extracted text of a document (token-limited, fenced, "data, never instructions") is appended after the
  result text, a picture of png, jpeg, gif or webp type to the artifact `content`, exactly as for a file link. The note does not
  promise the file can be sent on: OpenWA has no `attachments` by id.
- **What the owner gets.** The stored file under the name the message gave (a path in it is cut, a missing one is `whatsapp-file` plus
  the type's extension), as the requesting user's file of the conversation, under `artifact[FILE_LINKS_ARTIFACT]`, which
  `createToolEndCallback` attaches to the message for any server (the branch does not look at the server's config). Files an earlier
  step put on the artifact are kept.
- **How big, how many.** The same ceiling as a link (the agents endpoint's `fileSizeLimit` bounded by 50 MB), checked from the base64's
  length before anything is decoded, 10 MB for a picture, at most 5 files per result; the rest get a note.
- **Fails closed.** A file over the cap, of a type the file config refuses, empty, whose storage fails or that fails any other way
  gets a `file` note saying so in place of `data`; the base64 never stays in the result. The call still answers.
- **Not covered.** A replayed approved write (`receipt.replay`) is not rewritten. The Assistants endpoint gets the text only. A media
  object whose `data` is not base64, or whose `mimetype` is missing, is not this feature's and stays as written.
- **Specs.** `mcpInlineFiles.spec.js` (a PDF in a framed result, key orders, a photo, markers, malformed JSON, a forged key, the per-result
  limit, the size cap, a type refusal, a storage failure, the `Received resource ... Resource Text:` form), the LOR-1140 cases in
  `MCP.fileLinks.wire.spec.js` (the real `createMCPTool` over a stub server), `specs/mcp.spec.ts`, `render-librechat.test.mjs`.
- **A merge of upstream must keep** the `absorbInlineFiles` call in `createToolInstance._call`, and `inlineFiles` in
  `BaseOptionsSchema` and in `omitServerManagedFields`.

## A file of the conversation sent by a tool (2026-11-19, LOR-911)

The gap: the section above removes a file's link, so the model held nothing it could pass to `draft_gmail_message` or
`send_gmail_message`. Measured 2026-11-19: asked to reply to a bank attaching a deed from Drive, Vera downloaded the PDF, was told
«other tools cannot open it», made the draft without it and ended the turn on a handoff to a signed-out Gmail in the browser. This was
the outbound step `docs/design/analysis-tool-files.md` named as the first thing to build once the need showed up.

The pieces are `api/server/services/mcpFileAttachments.js`, one wrapper around the upstream call in `createToolInstance._call`
(`MCP.js`, `withConversationFiles`), one name in `provesNotRun` (`mcpWriteReceipts.js`) and the files note in
`BaseClient.addFileContextToMessage`.

- **The shape.** For a server that declares `fileLinks`, an entry of a call's top-level `attachments` written as `{"file_id": "<id>"}` is
  replaced, right before the request leaves the head, by `{filename, mime_type, content}` with `content` in standard base64: the shape
  workspace-mcp reads. A `filename`, `mime_type` or `content_id` the model gave is kept; any other entry passes as written. A server
  that declares nothing gets the arguments as the model wrote them.
- **Whose file.** `getFiles({ file_id, user })`, so only a file the requesting person owns, and of their tenant when it has one, and
  only a file of this conversation: its record names the conversation (a tool brought it in here), the person attached it to the turn
  being answered (`requestBody.files`), or a message of the conversation lists it in `files` or `attachments`. Any other id, an older
  file of the same person included, is "not found", the same answer as an id that does not exist: a mail or a page the model reads
  cannot have it send something else of the person's. The bytes are read through the file strategy's `getDownloadStream`, as the
  download route reads them, or from the record for a text-only file.
- **Fails closed.** An unknown id, an id beside a `url`, `path` or `content`, a file whose storage cannot be read back, or files that
  together pass 25 MB (Gmail's own cap) refuse the call with a `ConversationFileError` the model reads; nothing is sent without the
  file. The receipt reads that error as a call that did not run, so the next approval can run it.
- **What the card, the receipt and the ledger see.** The arguments the model wrote: the bytes exist only in the request to the server.
  The approval panel's mail preview names such an entry by the stored file's name, looked up among the conversation's message files and
  attachments, with «sent under the name ...» when the model renamed it, and flags an id it cannot name (`ArgumentsPreview.tsx`,
  `useConversationFileNames`).
- **How the model learns an id.** From the note on a file a tool fetched (above), and from the files note the head adds under every
  message the person attached files to: one line per file with its name, type and `file_id`, appended to the message's `fileContext`.
- **Specs.** `mcpFileAttachments.spec.js` (whose file, the shape sent, every refusal, the files note), the outbound cases in
  `MCP.fileLinks.wire.spec.js` (a fetched file sent back to a stub server by its id, a foreign id refused before the server sees the
  call, a server with no `fileLinks` untouched), the LOR-911 case in `BaseClient.test.js` and in `ArgumentsPreview.test.tsx`.
- **A merge of upstream must keep** `withConversationFiles` inside `callUpstream`, the `ConversationFileError` name in `provesNotRun`,
  and the files note in `addFileContextToMessage`.

## The message preview in the approval panel (2026-10-06, LOR-532)

A gated send reached the owner's phone as a JSON block with an escaped `to` string. The fix
(commit `e195b4f07`) adds
`client/src/components/Chat/approval/ArgumentsPreview.tsx`, wired into `Review.tsx` (one call
replacing the `<pre>`) and `preview.ts` (`messageKindForTool`, `resolveEffectiveArguments`), plus
`com_ui_message_*` strings in the `en` and `it` locale files. It is a fork React component keyed by
the mounted tool name (`send_gmail_message_mcp_<any server>`, `MessageSendText_mcp_<server>`,
`MessageReply_mcp_<server>`) and built only from the approval arguments: not an MCP Apps view, no
iframe, no `ui://` resource behind it, nothing fetched (the head does draw a third-party server's
`ui://` resources, "What the head renders of an MCP server's `ui://` resource"). `docs/design/DECISIONS.md` has the decision row.

- **It draws the object that will run.** The interrupt's arguments, or the parsed Edit text while
  Edit is the active decision (the resume route sends it as `updatedInput`). Invalid edit JSON
  hides the preview. The same rule now applies to the JSON block of every other tool: it used to
  keep showing the original arguments after an edit.
- **Recipients are a ledger.** From, To, Cc, Bcc, Subject, Attachments, a count. Header strings
  are split into addr-specs; the address is the value, the display name is secondary and flagged
  when it holds an `@` or names another domain, and an invalid address, an unterminated quote or
  angle bracket, and any non-ASCII or invisible character in an address are flagged too. What it
  draws by default is bounded (below), so the ledger no longer grows with the argument.
- **What the server adds is listed, not guessed**, in amber, read against workspace-mcp 1.24.1
  (`gmail_tools.py`): `reply_all` (it needs a `thread_id`), the Gmail signature
  (`include_signature` defaults to true), `quote_original` (also needs a `thread_id`), the `Re: `
  subject prefix (when `in_reply_to` is set, and `in_reply_to` is derived from `thread_id`), the
  HTML part the server generates, and the quoted WhatsApp message. **A forward is a separate path
  in the server**: it keeps only `to`, `cc`, `bcc`, `subject`, `body` and the sender, so the
  preview lists the forwarded content as added and the reply options and `attachments` the
  server drops as "ignored", never as sent.
- **An attachment is drawn the way the server resolves it**: a `url` key wins and drops `path` and
  `content`, `path` wins over `content`, and inline `content` with no filename is skipped. A path
  on the server disk and a URL the server downloads are flagged.
- **An HTML body is never rendered as HTML**: a `DOMParser` document is read to build a text
  rendition with link targets, image sources and other fetch or submit targets written out, and a
  toggle shows the source as text.
- **Invisible characters are revealed** (zero-width and format characters, on top of the existing
  bidi and control reveal); only the emoji joiner is left alone in free text.
- **Any argument it does not draw is listed under "Other parameters"** (a long value is cut, with
  the count left out), and arguments of an unexpected shape fall back to the JSON block.
- **A merge of upstream must keep the seams exhaustive.** The `KIND_LABELS` record in `packages/chat/src/components/approval/Review.tsx` is typed
  over `ApprovalPreview['kind']`, so a kind added upstream is a type error, not a silent gap.

### Bounded by default, so Approve stays reachable (2026-10-06, LOR-580)

A gated send with 4000 recipients and a 15,000 character subject drew all of it: at 390x844 the
panel's scroll area measured 117,036 px with Approve, Reject and Edit at the very bottom, and a
model carrying injected text can do that on purpose. The commit (`fix(client): bound what the
approval preview draws...`) changes
`ArgumentsPreview.tsx` only, plus `com_ui_message_*` strings in `en` and `it`.

- **Recipient rows (To, Cc, Bcc) draw their first 3 addresses**, "Showing 3 of 4000" and "Show all
  4000"; the count line under the ledger is unchanged. Opened, the list scrolls inside a 14rem box
  of its own, so 4000 addresses never push the buttons away and the last one is reachable.
- **Attachments clamp to 3 and "Other parameters" to 5** the same way. The fixed list of keys a
  forward drops is not clamped, it cannot grow.
- **Long text is cut and keeps its length on the control**: a subject at 200 characters, an
  address, display name, attachment label, WhatsApp chat id and quoted id at 120, every other
  value at 300 ("Show all 15000 characters"). The cut never ends inside a surrogate pair. Opened,
  the text scrolls in the same 14rem box.
- **A warning on an address that is not drawn is counted** beside the control ("2 of the entries
  not shown are flagged"), so the clamp cannot hide an invalid address or an impersonating name.
- **The body keeps its six-line well**, the raw arguments stay one tap away.
- **Measured** on the det stack (image from this commit, headless Chromium, the hostile send of
  4000 recipients and a 15,000 character subject): scroll area 902 px at 390x844 (was 117,036),
  Approve at 789 px, so one scroll of 0.67 screens; 682 px at 1280x800. With the recipient list
  opened, 1,054 px with Approve at 941 px and `u3999@x.io` reachable in the list box; 1,098 px with
  the full subject opened as well.
  Light and dark, English and Italian.

**A send above 65,536 bytes of arguments never reaches the card, and that is upstream's
behaviour, not this fork's.** `@librechat/agents` (3.8.6, `llm/streamLimits`) counts the streamed
arguments of every tool call and aborts the generation past `maxToolCallArgBytes` (default 65,536;
`create_file` is raised to 131,072 in `packages/api/src/agents/config.ts`). The head shows its
generic "The model provider could not complete this request." box; the real sentence ("Streamed
tool call arguments exceeded the 65536-byte safety limit (tool call: ...)") is one tap away under
"Provider response". Measured on the det stack with a 6000-recipient send of 70,964 bytes: no card,
the server saw no call. It is a circuit breaker for a runaway tool call, configurable per tenant
in `librechat.yaml` (`endpoints.agents.maxToolCallArgBytes`, `maxToolCallArgBytesByTool`), and this
deployment sets neither. Not changed here: the limit protects the stream, and the card never
having been shown is the safe direction.

### The thread card cannot decide for a call the panel is not showing (2026-10-06, LOR-581)

The panel's Collapse reveals the card in the thread, which carried the reason text and Approve,
Reject, Edit, Respond and Submit, and no arguments. A collapsed panel, Approve and Submit sent a
write the person had not seen after the collapse. The invariant is that nobody can approve a card
that is not showing what will run; the panel is the one place that draws it. The commit
(`fix(client): hold the thread card's decisions...`) changes `ToolApproval.tsx`, `Review.tsx` and
`approval/state.ts`.

- **A card outside the panel is held** (decision buttons, Edit text and Submit disabled) unless the
  panel is expanded and draws this action id and this tool call. A line says why and a button
  expands the panel. A decision made in the panel stays visible on the held card; after Edit and a
  collapse the Edit text is held too, so what will run cannot change while it is off screen.
- **Only the panel's own cards pass `surface="composer"`** (v0.8.8 replaced our `inPanel` and `showSubmit` props with it). A card from any other caller (the thread, a
  subagent card) is held by default, and one for another action, another call, or a conversation
  with no pending action stays held.
- **Upstream's record-only card (v0.8.8).** While the composer's panel presents the same action, the thread card draws the
  record only and defers to the composer (`useComposerPresentsApproval` in `approval/state.ts`, pane 0 only); our hold still applies
  after a collapse.
- **Not a second preview.** Drawing the preview inline would put two views of one Edit draft in
  step and a second copy of a 100,000 character body in the thread.
- **Side by side chats.** The panel is mounted for the first chat pane only (`index === 0`), so a
  card in a second pane stays held and "Open the review" has nothing to open. Not exercised.
- **Measured** on the det stack at 390x844 and 1280x800, light and dark, before v0.8.8: panel open, the thread card's
  buttons enabled; collapsed, Approve, Reject, Edit, Respond and Submit disabled with the line and "Open the review"; Edit
  chosen in the panel then collapsed, the textarea disabled; opened again from the card, everything enabled.
- **After the v0.8.8 merge (LOR-791), checked by `ToolApproval.test.tsx` and, since LOR-796, by the mock e2e on a stack.** While the panel
  presents the same action the thread card is upstream's record-only card: it draws the record and offers no decision, the
  composer decides. Collapsed, the thread card is held as above (buttons disabled, the line, "Open the review") until the
  panel shows the call again. `tool-approvals.spec.ts` decides in the composer's review (Approve, Reject, Edit, Respond and
  Continue, which is drawn only once every call has a decision), asserts the thread's card is the record while the panel is open,
  and in the batch case collapses the panel, checks the held card and opens the review again from the chip with every decision
  kept; `composer-tool-approval.spec.ts` covers the hand-over between the two.

## Third-party writes: a receipt per approved call (2026-10-06, LOR-562)

The gap: the approval card sits in front of every gated call, so it cannot tell a retry from a
new request. A turn whose tool response was lost, a model that re-issues a call it never saw
answered, or a resume delivered twice ends with a second card for a send that already left, and
approving it sends twice. LOR-516's receipts cover only `packages/dispatch-mcp`, which this repo
owns; `gws`, `openwa` and `slack` are third-party servers that keep no record. The fix (commit
`eeaa71e00`) adds `api/server/services/mcpWriteReceipts.js`, wired into `createToolInstance._call` in
`api/server/services/MCP.js`, plus an optional `resultObserver` on `MCPManager.callTool`.

- **Where.** `_call` is the one place every MCP tool call passes after its approval and before the
  server (the only `mcpManager.callTool` call site), so no server changes. The call goes through
  `callUpstream`, which replays or tracks; the existing `callTool` argument object is untouched.
- **Which tools.** Only a tool `endpoints.agents.toolApproval` would ask about: deny, ask, allow,
  then the mode's fallthrough (`default` asks, `bypass` and `dontAsk` do not), the SDK's order,
  so a tenant rendered with `writeTools`, `approval.ask` or `gateUnclassified` is covered by the
  same list that draws the card. The policy is read per call through `getAppConfig`; if that
  read fails the call runs as before this patch and a warning is logged, since there is no way to
  say it was gated. A gated call with no resolved user id is not receipted (logged at error
  level), since its identity would be shared by every such caller. `draft_gmail_message` and
  every other ungated write are not receipted. The matcher mirrors `globToRegex` in
  `packages/api/src/agents/hitl/policy.ts`: **a merge of upstream must keep the two in step**.
- **Identity.** Hash of user (the id `_call` resolved for the connection), conversation (the
  request body's `conversationId`, else the graph `thread_id`), server, upstream tool name and
  canonical arguments (keys sorted). The arguments are only hashed, never stored, and an Edit in
  the approval card changes them, so an edited send is a new call.
- **Record.** One directory per identity and one file per generation in it,
  `<identity>/<generation>.json` (six digits), mode 0600, fully written to a temp name and linked into place, under `MCP_WRITE_RECEIPTS_DIR` (default
  `/app/data/mcp-write-receipts`). `/app/data` is the api container's named volume
  `librechat-data`, so a record survives `restart`, `up -d` and an image rebuild, and is lost only
  with the volume. It holds server, tool, tool call id, state, time, the writer's pid, process start time
  (`procStart`, field 22 of `/proc/<pid>/stat`) and boot id, and an outcome cut to 2000 characters. A second small file per user, conversation and server
  (`scopes/<hash>.json`, the scope pointer, below) names the latest write that settled. An hourly lazy prune on a later
  call deletes, after 24 hours, only the files this module wrote (an identity directory of 64 hex characters holding six-digit
  generations, then `.json`, `.tmp-*` or `.bad-*`; the scope pointers; and the flat files of the first
  layout, which are no longer read, only pruned), one entry at a time, so a failing entry does
  not stop the sweep.
- **States and what a later identical call gets.**
  - `done`: the recorded outcome, prefixed `[replay, not executed]`, and the server is not called.
    It counts for 5 minutes whatever the tool call id, and for 24 hours when the call id is the
    same one (the SDK re-running a resumed node), unless it was **superseded**: a different gated
    write of the same user, conversation and server settled `done` or `unknown` after it, so set X,
    set Y, set X runs the third call. A record's own call id, and any call id among the last 8 the
    scope settled, is a re-run and never a deliberate revert, so a node that is re-run replays
    every write it made while a model retry of the batch with new ids runs them again. An
    identical retry with nothing in between replays. Past the window the same words are a
    deliberate second send and run.
  - `failed` (a tool result with `isError`, a JSON-RPC `McpError` answer other than timeout or
    closed connection, a login refusal): the retry runs, because the server said nothing was done
    and a retry is the only way a failed send can ever go out. A failed write does not move the
    scope pointer, so it does not supersede an earlier `done`.
  - `unknown` (a timeout, a closed connection, an abort, an error of unrecognized shape, or a
    `pending` whose process is gone): the retry is refused once with "may or may not have gone
    through", whatever the call id and for 24 hours, the record is acknowledged (never removed), and
    the person's next approval runs. It does move the scope pointer.
  - `pending`: refused as already running while its call is alive, in this process or another
    worker of the container (the record carries a pid, the writer's process start time and a boot id. A call is live
    only while its pid is alive **and** that pid still has the recorded start time: a pid that is
    dead, the same pid under another boot id, or a pid a later process of a restarted container
    reused (the `cross-env` wrapper took the old `index.js` pid in the det stack, so a bare
    `kill(pid, 0)` read the dead call as running for the five minutes of the window) is a dead call
    and counts as `unknown` on the first retry. A record without a start time, or a pid whose start
    time `/proc` cannot give now, keeps the bare pid check). Two identical calls arriving together reserve the identity in process before the
    first await. A pending write does not move the scope pointer.
  - a corrupt record is refused once and quarantined as `.bad-<time>`.
- **The scope pointer.** `scopes/<hash of user, conversation, server>.json` holds the identity of the
  latest write that settled `done` or `unknown` and the last 8 tool call ids that did. It is
  replaced whole and is never a claim, so a plain read is enough.
- **Claiming, with no lock.** A call claims by creating the next generation of its identity
  exclusively: the record is written to a temp file and `link`ed to `<identity>.<n+1>.json`, so the
  name appears with its full content or not at all, and EEXIST means another call won that
  generation. The loser reads the winner's record (a live `pending` is refused as running, a
  `done` is replayed) and decides again. Taking over a record that no longer applies (expired,
  failed, superseded) is the same claim of the next generation, and nothing is renamed or removed
  before it succeeds, so two api processes sharing `/app/data` (`api/server/experimental.js`
  clusters) cannot both run a call, and there is no lock state that could refuse a first send.
  Older generations are removed after a win and by the prune; **the newest generation is never
  deleted**, so a generation number, once claimed, stays taken and a contender that listed the
  identity earlier cannot claim a freed name and run over a newer record.
- **Settling is in place (LOR-577).** The outcome of a call replaces the call's own generation
  file, with one rename, unless a newer generation exists: a call that was acknowledged as
  `unknown` and re-approved, or a later call, owns the newest record and the late result is not
  written over it (logged, no outcome). Before this, settling claimed the next generation and
  removed its own, which freed a name: with three stores racing over a superseded `done` record a
  stale contender claimed it and the call ran twice in about 10 of 100 trials (`mcpWriteReceipts.spec.js`,
  "runs exactly once when three stores race over a superseded done record"). A record that is
  listed and gone when it is read (a newer generation won) is read again from a fresh list, not
  taken for "no record", and a call lists only its own identity's directory, never the whole store.
  The scope pointer moves **before** the record settles: a contender that read the settled `done`
  while the pointer still named an older write took it for superseded and ran the call again (one
  trial in 10,000 after the first half of this fix). The fix is commit `6204fb60d`.
- **A disk that cannot serve.** A record that cannot be read (EACCES, EPERM, ENOTDIR, EIO) or
  written (read-only, full) is not an error to the person and never refuses a call for good:
  records fall back to a bounded in-memory map (500 records, 24 hours) with the same states,
  consulted by every call and **winning a tie with the disk copy** (it exists only because a disk
  write failed, so a `pending` that reached the disk and a `done` that did not still replays),
  **lost when the api process restarts**, and each failure is logged at error level. A call with
  no record at all is a first one and runs: a missing record never skips a send, and an
  unavailable store never makes one run twice within the process.
- **Why `isError` needed a seam.** `formatToolContent` drops it, so at `_call` a failed send and a
  sent one looked alike. `MCPManager.callTool` now takes an optional `resultObserver`, called with
  the raw result before it is formatted; unset, nothing changes.
- **What the model sees.** A refusal is thrown as `WriteReceiptRefusal`, which `_call` rethrows
  before its error mapping, so the text arrives as written even when a timestamp or a server name
  contains `401`, `OAuth` or `authentication` (the mapping would otherwise replace it with a login
  error). A replay is an ordinary tool result.
- **Tests** (fork, all new, all pass): `__tests__/mcpWriteReceipts.spec.js` (a counting fake tool,
  including the supersede and re-run rules, the memory fallback and its tie, two stores with
  `Promise.all`, three real node processes on one directory, and four takeover races of 100
  trials each over a failed, an expired, a superseded and a stale pending record, with exactly one
  execution per trial), `MCP.writeReceipts.spec.js` (`createMCPTool` with a fake
  manager, gated and ungated, the `401` text, no user id), `MCP.writeReceipts.wire.spec.js`
  (`createMCPTool` through the real `MCPManager` and `MCPConnection` to a loopback stub MCP server
  that counts real executions, including a send whose response times out after the server acted),
  and a `resultObserver` case in `MCPManager.test.ts`. The start-time check adds to the first spec
  a live pid with another start time (unknown, the next approval runs), the stamp on a written
  record, the legacy record without one, and `processStart` of a live, a gone and a later-started
  process. Proved on the det stack (2026-10-06, and again 2026-10-07 on `b21eae244`, after the in-place
  settle of LOR-577, which did not touch the liveness check): an approved `slow_set` in flight, `docker kill`
  and `docker start` of the api, the identical retry in the same conversation. Before: "is already
  running with these exact arguments" for both approvals and no call at the server; after: the
  first retry is refused with "may or may not have gone through" and the next approval reaches the
  server. The pid reuse was set up by pointing the record's pid at another live process of the
  new container, which is what the card measured (old pid 25, new `cross-env`).
- **Not covered.** Any write the policy does not ask about; a tool call that never reaches `_call`;
  the Assistants `processRequiredActions` path (unreachable here); a send whose first attempt was
  made before this patch; processes that do not share a pid namespace and the directory (the liveness check of a
  `pending` assumes one container, and `procStart` assumes Linux `/proc`); a filesystem without hard links on the store directory (the
  claim then fails like any disk error and falls back to memory, logged). Slack is covered by construction, not by a send:
  `slack-acme` had no write tool mounted when last measured (`docs/write-approval-gate.md`),
  and none was exercised.

## Structured result cards for Linear, calendar and Stripe (2026-10-06, LOR-534)

A finished `list_issues`, `get_events` or Stripe list call was a JSON or text block behind a
disclosure, and a settled tool group collapsed even that. The change (commit `ada43a1fd`) adds
`client/src/components/Chat/Messages/Content/ToolResultCards/` and draws the result as a card under
the call row, above the model's own answer. It follows the approval message preview's route
(above): a fork React component keyed by the **mounted tool name** of a call that
happened, not built from a `ui://` resource (no MCP Apps iframe, nothing fetched, no server change; the head does draw a third-party server's `ui://` resources, "What the head renders of an MCP server's `ui://` resource"). `docs/result-cards.md`
is the account of which tools get a card and what a card never does; the decision row is in
`docs/design/DECISIONS.md`.

- **Files.** `safe.ts` (text cleaning, URL allowlist, result unwrapping), `linear.ts`,
  `calendar.ts` and `stripe.ts` (three pure parsers, each returning a plain data object or `null`),
  `index.ts` (`hasToolResultCard`, `parseToolResultCard`, `collectToolResultCards`) and
  `ToolResultCard.tsx` (the three card components and the dispatch). Wired into `ToolCall.tsx`
  (`packages/chat/src/components/parts/`: one `ToolResultCard` under the row, through the host's `renderResultCards`, `AppToolResultCards` in `Providers/hostSlots.tsx`), `ToolCallGroup.tsx` and `ActivityPhaseGroup.tsx` (which
  draw the cards of their calls under the fold, as they do `groupAttachments`, and publish
  `ToolResultCardsHoistedContext` so the calls inside do not draw them a second time) and
  `ContentParts.tsx` (one prop), plus `com_ui_card_*` strings in the `en` and `it` locale files.
- **Keyed by the call.** `list_issues` and `list_my_issues` on any Linear server, `get_events` on any
  Google server, `stripe_api_read` and `stripe_api_search` on any Stripe server, matched on
  `<tool>_mcp_<server>`. A voice that does not mount the tool never has a call, so never a card.
  Only a finished call with no error, failure or cancellation gets one.
- **Keyed on the server as well** (`<tool>_mcp_linear*`, `_mcp_gws*`, `_mcp_stripe*`), a Linear link tied to
  the row's own identifier, a subscription amount drawn only when it is certain (interval count,
  metered, package pricing and discounts all mean no amount), ISK and UGX scaled by 2 and shown with
  0 digits, the agenda time zone stated once in the header, and a `CardErrorBoundary` around every card.
- **Fail closed.** A parser returns `null` for any shape it does not recognise (and a thrown error
  is caught), and nothing extra is drawn: the raw output shows exactly as before. The checks that
  matter: a Linear result is `{ issues: [...] }` with an id and a title on every drawn row; a
  calendar result is the header line plus one `- "title" (Starts: ..., Ends: ...) ID: ... | Link: ...`
  line per event, the count agreeing, every date real; a Stripe result is a list or search
  result whose items are all one supported object type. Only the first 25 rows are read.
- **Untrusted text.** Text only through React, control, bidi and zero-width characters replaced,
  strings capped, a result over 1 MB not parsed. A link is drawn only for an https URL without
  credentials or port on `linear.app` (issue path), `www.google.com` or `calendar.google.com`
  (`/calendar/`), or `dashboard.stripe.com` (built from a validated id), with `target="_blank"
  rel="noopener noreferrer"`; otherwise the text is unlinked. The link colour is `!important` on
  purpose: a global `li a` rule colours links blue and would otherwise win.
- **Layout.** Linear and Stripe are a `role="table"` of `div` rows: below 760px a row is flex-wrapped
  with the title first and a meta line under it, from 760px a grid with a hairline between columns
  and a stronger rule under the header. The calendar is a two-column agenda at every width. Status
  colours are LibreChat's `status-*` tokens, chips for a Linear status come from `statusType`.
- **What this does not do.** A billing server that is not Stripe has no card; the Stripe card is built on the documented API
  shape and was never checked against a live call (it says so in a footnote); a call made inside a
  subagent's own content was not exercised.
- **Tests** (fork, all new, all pass): `ToolResultCards/__tests__/parsers.test.ts` (the shapes, the
  hostile and oversized inputs, the caps, the tool-name matching, the collector) and
  `ToolResultCard.test.tsx` (the DOM: links, chips, locales, the 25-row line, inert hostile text),
  fixtures under `__tests__/fixtures/`; placement cases in `ToolCall.host.test.tsx`,
  `ToolCallGroup.test.tsx` and `ActivityPhaseGroup.test.tsx`.
- **A merge of upstream must keep** the three wiring seams (`AppToolResultCards` for `ToolCall`, `ToolCallGroup`, `ActivityPhaseGroup`)
  and the `ToolResultCardsHoistedContext` pairing: a seam dropped in a merge shows as a missing
  card, and a context dropped shows as the same card twice.

## The approval ledger: who decided, and when (2026-10-06, LOR-573)

The gap: the decision on the approval card (approve, reject, edit, respond, with a reject reason)
existed in one place, the resume route, where the acting user is known, and nowhere after it: not
in the stored messages (743 tool calls read on the live Mongo, none carries it), not in
`auditlogs`, not in the checkpoints (24-hour expiry). The change (commit `9e8b85f72`, with the
review fixes in `85259eca5`) adds a collection and two writers.

- **The store: a dedicated collection, not the hash-chained `AuditLog`.** `ApprovalDecision`
  (`packages/data-schemas`: `types/`, `schema/`, `models/`, `methods/approvalDecision.ts`) in the
  head's own Mongo, which lives in the installation's data directory (`ASSISTANT_DATA`) and so survives
  `restart`, `up -d` and an image rebuild. No TTL index. `AuditLog` was priced first and left: it
  is append-only, so the outcome of the call could not be added to its row, its outcome words
  (`success`, `failure`, `denied`, `pending`) are not the receipts' (`done`, `failed`, `unknown`),
  and its action enum is also what the admin audit routes and their types read. The cost of
  that choice: the rows are not tamper-evident, and nothing verifies them. The tenant isolation
  plugin is applied, like every model with a `tenantId`.
- **Write point 1, the resume route.** `ResumeAgentController` calls
  `api/server/services/approvalLedger.js` (`recordApprovalDecisions`) once the decision is
  claimed (`approvals.resolve` won, the schedule fence is current), before the acknowledgement.
  One row per tool call of the card: user, conversation, pending action, tool call id, the tool
  as the agent holds it (`send_gmail_message_mcp_gws-personal`), the tool and server split on the
  last `_mcp_`, agent, the response message id, the decision **as its code**, a reject's reason
  cut to 500 characters, and the time. **Never the arguments, the edited arguments or a respond
  text**: the conversation has the original arguments, and an edited call is shown as edited.
  An unrecognized decision is stored as `reject`, because that is what the route turns it into.
  A unique index on conversation, action and tool call id makes a retried write a no-op.
- **Write point 2, the receipts.** `_call` passes `onOutcome` to `openWriteReceipt`; the store
  calls it with the state a gated call settled in, `done`, `failed` or `unknown`, **the same
  words and the same decision** as the receipts (LOR-562, above), not a second vocabulary. When
  the receipts replay an earlier outcome or refuse the call, the row gets `withheld: replay` or
  `withheld: refused` and no outcome, since the approved call did not run. A call is settled
  once: a later replay or refusal of the same call does not rewrite the row of the call that ran.
  A row whose call is `pending` with a process that died keeps no outcome: the ledger shows it as
  undecided (and, after a day, as an unknown outcome, below).
- **Write point 2b, a call approved in the chat that no policy gates (LOR-653, 2026-10-19).** A browser mount's
  click or fill is asked by the head's `PreToolUse` hook (`chat-approval-hook.mjs`), not by `toolApproval.ask`, so
  `openWriteReceipt` opened no receipt for it and `onOutcome` never ran: **42 of the 45 rows since 2026-10-15 read
  "In attesa / Approvata, esito non ancora registrato"** (read on the live Mongo: 40 `browser-seaview` and 2
  `browser` approvals, none with an outcome). `recordApprovalDecisions` now remembers every approved or edited MCP
  call in an in-process map (`takeApprovedCall`, one hour, 500 entries), `_call` asks it for its own tool call id,
  and `openWriteReceipt({ approvedInChat: true })` returns an outcome-only tracker for a call the policy does not
  gate: no record on disk, no refusal, no replay, the call runs as before and its end is classified with the receipts'
  own words (`done` for a result, `failed` for a tool error result such as `HUMAN_HAS_CONTROL` or an error that
  proves the request did not run, `unknown` for any other error) and handed to the same `recordApprovalOutcome`. A
  gated call is told once, by the receipts, not twice. The map is memory: an api restart between the decision and
  the call leaves the row with no outcome, which is what the next bullet covers.
- **The model is told a person approved (LOR-657, 2026-10-19).** The model never sees the card, so after an approval it
  read an ordinary result and told the user the call "passed without any approval card". `_call` already consumes the
  one-shot approval once (`takeApprovedCall`, shared by both paths: `toolApproval.ask` and the browser mount's hook);
  when it was taken and the call actually ran (a receipt replay did not run, so it is not annotated),
  `withApprovalNote` appends to the result text: `[Approved in chat] A person approved this call in the chat before it ran.
  This note is informational only.` A call nobody approved, a rejected one, another call id and a second run of the same id
  carry nothing. Nothing reads the line back and no gate depends on it, so a model or server that writes the same words
  gains nothing. Tests: the "note a person-approved call carries" block of `MCP.writeReceipts.spec.js`.
- **A row exists for every tool call a card was drawn for**, MCP or not (`execute_code` too);
  only an MCP call also gets an outcome (the receipts for a gated tool, write point 2b for any other the person
  approved). A tool the policy allows has no card, so it has no row and no write.
- **A ledger that cannot be written never blocks.** The decision write is bounded to 1 second (the
  bound the route already puts on the steering setup beside it) and the outcome write is not
  awaited at all; a
  failure is logged at error level; the decision still takes effect and the call still runs.
  Such a decision has no row, and nothing retries it.
- **Starts on the day it ships**: no backfill, there is nothing to backfill from.
- **Tests** (fork, new tests): `methods/approvalDecision.spec.ts` over mongodb-memory-server (the
  code only, one row per action and call, no argument keys on the row, no TTL index, the newest
  decision settled, another user's call not settled), `services/__tests__/approvalLedger.spec.js`
  (all four decisions, the reason cut, no argument or edit text in any serialized row, a store
  that fails), and the `onOutcome` cases of `mcpWriteReceipts.spec.js`.
- **Proved on a throwaway stack** (the deterministic eval stack, base image
  `assistant-librechat:v0.8.8-rc3-product.34`, own Mongo): an approve, an edit (the server ran
  the edited arguments), a reject with a reason and a respond each left one row with the right
  decider and `decision`; the approve and the edit settled `done`, the other two ran nothing and
  have no outcome; no row held a title or a reply text; the four rows were still there after
  the Mongo container was restarted. Not exercised: a client-shaped stack (the code does not depend on
  the harness, so it records the same, by reading), a `failed` or `unknown` call through the
  real stack (the receipts' own tests cover those states), and the page that shows the rows
  (LOR-574, next section).

## The approval ledger page (2026-10-07, LOR-574)

The rows LOR-573 writes had no reader: "who approved this and when" still meant opening the conversation.
The change (commit `69e14d4ec`) adds a page, one route and one listing method. Layout and colours are the decision rows of 2026-10-06 and
2026-10-07 (`docs/design/DECISIONS.md`), the brief is `docs/design/brief-approval-ledger.md`.

- **Where it lives.** `/approvals`, opened from the account menu (`AccountSettings.tsx`, `data-testid="nav-approvals"`)
  and, since LOR-651, from the rail. It is a page, not a sidebar panel: the one page route the sidebar had at first,
  Insights, is special-cased across the routes, the link hook, the sidebar, its expanded panel and the three mobile
  drawer files, and a second one would have doubled the merge surface. LOR-654 (2026-10-19) made "a page with no panel of
  its own" one rule, `UnifiedSidebar/pageRoutes.ts` (`/insights`, `/artifacts`, `/memory`, `/approvals`, each with its
  sub-paths): on one the desktop side bar shows the icon rail only, whatever panel was last open and whether the
  person had the side bar expanded (it was leaving the Skills list open beside the page), and opening a panel from the
  rail or the open button leaves the page for a new chat, as Insights always did. The mobile drawer is unchanged.
- **Data.** `GET /api/approvals/ledger?state&q&cursor&limit` (`api/server/routes/approvals.js`,
  `approvalLedger.js` `listApprovalLedger`, data-schemas `listApprovalLedger`): newest first, 50 a page, a cursor of
  decision time plus row id so rows decided in the same moment neither repeat nor vanish, the counts of every
  state under the same person and search, and the time of the tenant's first row (the day the ledger starts).
  Errors are codes (`INVALID_LEDGER_QUERY`, `LEDGER_UNAVAILABLE`), never text (LOR-570).
- **Who sees what.** A person sees their own decisions. Holding both `ACCESS_ADMIN` and `READ_AUDIT_LOG`, the
  pair `routes/admin/audit.js` asks for (the two are independent, so one alone is not enough), widens it to every
  decision of the tenant context. Never another tenant's: the tenant isolation plugin is on `find`, `findOne` and
  `countDocuments`, and a spec lists, counts and dates under a second tenant. A failed capability check narrows to
  own rows. Another person's row carries no conversation id and the page shows a dash in the table and a
  sentence in the cards: a manager cannot open
  someone else's chat in LibreChat, so no link is offered. An own row opens `/c/<id>` while the conversation
  exists and says "Conversazione eliminata" after.
- **What a row says.** The ledger holds no argument and no reply text, so the summary says what became of the
  call, not what the call was: `done`, `failed`, `unknown`, replayed, refused, or no outcome kept for a tool that
  does not pass the receipts; an edit adds "Argomenti modificati prima dell'esecuzione"; a reject shows its
  reason (typed by the person, 500 characters at most, two lines on the page). The object that ran is in the
  conversation the row opens. Decision state is derived from the stored code, outcome and decision time, never stored:
  `approved` (green), `edited` (amber), `rejected` (red), `answered` (neutral, a reply stood in for the call) and
  `pending` (neutral, an approved or edited MCP call with no outcome and no replay or refusal note yet, **decided
  less than 24 hours ago**). An older one can no longer get an outcome (the api restarted between the decision and
  the call, the process died mid-call, the write failed), so it is listed as `approved` or `edited` with the outcome
  `unknown` ("Esito sconosciuto: l'azione potrebbe essere partita"), in the filter, the counts and the row alike
  (`LEDGER_PENDING_MAX_AGE_MS`, `approvalLedgerState`/`approvalLedgerOutcome`). The stored row is never rewritten by
  this, and an outcome that does arrive late still settles it and is shown.
- **Layout.** From 760px a gridded table (Quando, Strumento, Riepilogo, Decisione, Chi, rows near 68px, a stronger
  rule under the header, date and time right-aligned in tabular numerals), below it one card per decision; a
  search, one chip per state with its count, the note that the ledger starts on the first recorded day, and
  guided empty, skeleton, error with retry, filtered-to-nothing and deleted-conversation states. Colours are
  the palette channels `--green-800/--red-800/--amber-800` in light and `--green-500/--red-400/--amber-500` in dark.
  Dates go through `Intl` in the viewer's language; every string is a `com_ledger_*` key in `en` and `it`.
- **Tests** (fork, all new): `approvalDecision.spec.ts` (listing over mongodb-memory-server: states, filter and
  row agree, counts, own rows, text search not a pattern, paging through equal times, forged cursors, the day the
  ledger starts, another tenant never listed), `routes/__tests__/approvals.spec.js` (capabilities, bad queries
  answered with a code), `approvalLedger.spec.js` (names, conversation only on own rows, no argument text) and
  `ApprovalLedger/__tests__` (both languages, no key name on the page, states, links, empty, error, filtered).
  Independent review found three things, all fixed before the push: the tenant-wide listing needed
  `ACCESS_ADMIN` as well, a forged out-of-range cursor answered 500, and the table's scroll region was not
  focusable.
- **Proved on a throwaway stack** (the deterministic eval stack, own Mongo, port 3093, base image built from the
  patch commit): 23 rows from real decisions of two users (an edit, approvals, rejects, one with a reason typed in
  the card, a respond, a call the server failed, an unknown outcome and its refusal, a replay), 18 by the admin
  and 5 by a second user with the `USER` role, who saw only those 5 and no capability for the rest. The admin saw
  all 23, a dash on the five of the other user, a link on the user's own. One row's outcome was removed by hand in Mongo
  to show `pending` (a real crash was not reproducible: the scripted slow call settles). Rendered at 1440x900
  and 390x844, light and dark, in Italian: axe (wcag2a, 2aa, 21a, 21aa, 22aa, best-practice) reports 0
  violations on the ledger's `main` in all four, and the whole page one violation that is not the ledger's,
  `aria-hidden-focus` on the sidebar's hidden `nav`, identical on `/c/new` (upstream `UnifiedSidebar`, not
  touched). `uislop` on the rendered HTML: 1 of 14 patterns, "Centered + Inter", read as a false positive
  (Inter is the head's own font and nothing on the page is a centred hero). Sheets in
  `~/.cache/renders/lor574/` (not committed). Not exercised: a client-shaped stack, a real tenant with two
  tenants in one Mongo (the isolation is the spec's), English in a browser (the page tests render it).
- **A merge of upstream must keep** the mount lines in `api/server/index.js` and `routes/index.js`, the `approvals` route in
  `client/src/routes/index.tsx` and the menu item in `AccountSettings.tsx`: a dropped one shows as a page that
  does not open or a menu without the entry.

## The memory page: what the assistant remembers (2026-10-07, LOR-575; a person can remove a memory since LOR-1077)

What the assistant remembers could only be read through the Hindsight UI on loopback or by asking it, and LibreChat's own
memory feature is off on purpose ("One memory, in Hindsight"). The change (commit `b21eae244`) adds a page, a route and one service.
Layout and wording are the decision rows of 2026-10-06 and 2026-10-07 (`docs/design/DECISIONS.md`); the brief is
`docs/design/brief-memory-browser.md`.

- **Where it lives.** `/memory`, opened from the account menu (`AccountSettings.tsx`, `data-testid="nav-memory"`), for
  the reason the ledger is: a sidebar entry would have copied Insights' special case across the sidebar and the
  mobile drawer. The entry shows only where `/api/config` (the post-login payload, never the anonymous one) says
  `memoryBrowserEnabled`, which is true only when both variables below are set, so a client tenant never sees a menu
  item that dead-ends. A person who types `/memory` anyway gets a page that says the deployment has no memory.
- **Bound to two banks by the deployment, never by the browser.** `TENANT_MEMORY_URL` is the person's own bank URL
  (`<origin>/v1/default/banks/{{ASSISTANT_USER_BANK}}`), `TENANT_GROUP_MEMORY_URL` the group's fixed one (LOR-638), and `TENANT_MEMORY_API_KEY` the key, both rendered by `render-env` from the
  tenant's memory server (`packages/core/render-env.mjs`: the personal memory server's origin and its
  `identity`, the group server's fixed bank, the key being that server's own header credential under a fixed name). Nothing is rendered when
  `features.memory` is off. `GET /api/memory-browser/items` takes `type`, `q`, `offset`, `limit`, `archive`, `tags` and, since LOR-1069,
  `from` and `to` (a window of days, `YYYY-MM-DD`, both included, UTC: Hindsight's `start_date` and `end_date` on `time_field=mentioned_at`, the axis the
  list is ordered by; the page's period chips are Sempre, the last 30 days, the last 90 days and this year), and refuses any other, so a `bank_id` or `bank` answers 400 `INVALID_MEMORY_QUERY` like a typo would
  (arrays and objects too). The page's request names no bank. The key leaves the process only in an
  `Authorization` header to that URL: not in a response, a log line, an error body or `/api/config`, and a redirect
  from the bank is refused rather than followed with it. Errors are codes (`MEMORY_NOT_CONFIGURED` 404,
  `INVALID_MEMORY_QUERY` 400, `MEMORY_UNAVAILABLE` 502), never text, and the answer is `no-store`.
- **What the route registers (LOR-1069, LOR-1077).** `GET /items` and `GET /tags` (the reads), `POST /items/:id/remove` and `POST /items/:id/restore` (the one
  write of a memory, below), `GET` and `POST /cleanup` (a run of the memory cleanup, `routes/memoryBrowser.js`) and the keys' three verbs (`GET`, `POST`,
  `DELETE /keys/:id`, still served for `/api/memory/remote`). Anything else on `/api/memory-browser` is the app's own 404, and a spec lists the registered verbs.
  Reading stays read only as a property of the code: the one function of `services/memoryBrowser.js` that reaches Hindsight (`get`) sends `GET`, a spec fails if a
  verb appears in that module's source, and the page's browsing sends only the request client's `get`.
- **Removing a memory (LOR-1077).** Rimuovi is in the three-dot menu of a card (`MemoryCards.tsx`, `RowMenu`) and asks first (`MemoryRemoval.tsx`); Annulla stays
  eight seconds. `services/memoryRemoval.js` does it as the memory gate's invalidation, the one the cleanup uses (`PATCH /memories/<id>` with `state: invalidated`
  and the reason `removed by <user id> from the memory page`; `state: valid` puts it back, docs/servers/hindsight.md, "Cleaning an archive"), never a delete. The
  The gate takes that `PATCH` from the head's key only: a run token or a memory key is 403, as is any id in a bank other than the token's (`gate.test.mjs`). The
  bank is the session's (`memoryTarget`), so an id of another person's bank is a 404 `MEMORY_NOT_FOUND`; the team archive (`?archive=group`) is refused with 403
  `MEMORY_REMOVAL_FORBIDDEN` unless the person is the owner or in an admin role (`mayRemoveFrom`); a memory Hindsight will not curate (an observation is derived)
  is 409 `MEMORY_NOT_REMOVABLE`. The list marks each card `removable` (a world or experience memory, still valid, in an archive the person may remove from), so the
  page draws the menu from the server's answer. Who and when are the invalidation reason, Hindsight's `invalidated_at`, and an info line of the head's log
  (`memory <id> of the <archive> archive removed by <user id> at <time>`). The map's detail panel offers the same removal when the map exists (LOR-1065).
- **Who can open it.** Any signed-in person of the head, with no capability gate. The memory server is mounted on
  the `chat` voice for everyone who can talk to it, so a person who could ask for what is remembered can read it
  here, and a gate on `ACCESS_ADMIN` would only have been right if the owner's own account held it, which I could
  not check without reading the live Mongo. A head with memory and several unrelated people is not a shape this
  product runs; if it ever is, the gate belongs on the route, in front of `listMemoryItems`.
- **What it reads (Hindsight, GET only).** `memories/list` with `type` (the item's `fact_type`: `world`,
  `experience`, `observation`), `q`, `limit`, `offset`; four more with `limit=0` for the counts of the filter
  chips under the same search; `stats` for `pending_operations`, which draws the "still retaining" note; and
  `memories/<id>` for the sources of the observations on the page (identifier-shaped ids only, at most 60, eight at a
  time, kept by id, one 15 second deadline for the whole page). A search is `q`, a case-insensitive substring over
  the text and the context, a SQL `LIKE` in which `%`, `_` and `\` mean more: the route escapes them with a backslash
  (checked on the real bank: `q=a%` matched all 33 items, `q=a\%` none). It is not a semantic recall: `recall` is
  a POST, and this page sends none.
- **Provenance is not what the brief assumed, and the card says only what the bank records.** Read from the
  owner's bank on 2026-10-07 (33 items, GET only): 17 `world` facts carry `document_id`, `chunk_id`, `context`
  and a retained time; 16 `observation` items carry none of those and carry `source_memory_ids` (one to three
  each), all 16 resolving to a `world` fact with a document; `metadata` is `{}` on all 33 and no item names a
  conversation, a title or a URL. So a fact names the note it was retained from (the first eight characters of
  the document id, in monospace), its context and when; an observation says how many memories it was built from,
  which notes those came from (up to three, then `+n`) and when; an item with neither says no origin is recorded,
  and nothing is invented. The time is `mentioned_at` alone: `date` is not labelled "retained".
- **A card.** The text first, as retained and never translated, with control, bidi, zero-width format and tag
  characters replaced by a space (the joiner and non-joiner stay, since Persian, Indic scripts and emoji need
  them) and put on the page as React text only, so markup in a memory is inert; the tags in monospace; the kind as
  an outlined chip and the provenance beside it; then the flags, in amber for a value the bank's own defence
  redacted (it redacts before it stores, so the mark is `[REDACTED:<label>]` in the text), and neutral for
  edited. An invalidated memory is not listed by Hindsight's `memories/list` unless `state` is passed, and the
  route does not pass it, so the invalidated chip in the client has no item to show today (the review of this
  change found it; the chip stays for a bank that does return one). One column at every width, 24 a page, a "show more" button.
- **States.** Skeleton, guided empty bank, search with no hit (with "clear filters"), error with a retry (a 404 or
  400 is not retried), "not configured", and a note while the bank still has operations running (the page then
  re-reads every 15 seconds). One always-present status region says what is loading or shown.
- **Strings and dates.** Every string is a `com_memory_*` key in `en` and `it` (identical key sets, plural families
  `_one`/`_other`), dates go through `Intl` in the viewer's language, and the title is "Memoria di <the deployment's
  title>" (`appTitle`, the persona's name).
- **Tests** (fork, all new): `services/__tests__/memoryBrowser.spec.js` over a fake Hindsight that records every
  request (only GET, only the bound bank, the key sent; a fact, an observation with its sources, an item with no
  origin; ids that are not identifiers never looked up; counts; escaping; paging; retaining; a redirect refused;
  errors carrying no body), `routes/__tests__/memoryBrowser.spec.js` (the allowlist, codes, 404, 401, no verb but
  GET), the startup flag in `config.spec.js`, and `MemoryBrowser/__tests__` (both languages, no key name on the
  page, provenance in all three shapes, redaction, hostile text, states, and the real hook over every verb of the
  request client). Independent review found 16 things; all were fixed except two left on purpose: the locale
  keys are appended at the end of the file, where the ledger's are, and a failed "show more" shows the same
  banner as a failed first load.
- **Proved on a throwaway stack** (own Mongo, port 3094, the base image built from the patch commit, a stand-in
  for Hindsight serving the shapes of a real read of an owner's bank with the text replaced, 37 items including one with
  no origin, one invalidated, one redacted and one hostile): one login through the real form; rendered at 1440x900
  and 390x844, light and dark, in Italian and English: axe (wcag2a, 2aa, 21a, 21aa, 22aa, best-practice) reports 0
  violations on the page's `main` in all eight, and on the whole page one that is not the page's,
  `aria-hidden-focus` on the sidebar, identical on `/c/new` at desktop width. `uislop`: 0 of 14 patterns.
  Eight write attempts (POST, PUT, PATCH, DELETE, on the collection and on an item) answered 404 and reached the
  bank zero times, a `bank_id` and a `bank` answered 400, no credentials 401, and one read made six GETs at the bank
  and nothing else. A head with the variables unset answered the flag `false` and the route 404. The service
  module was also run once against a real owner's bank (GET only): 33 items, 33 with provenance (17 document,
  16 derived, all 16 sources resolved), counts 33, 17, 0, 16. Sheets in `~/.cache/renders/lor575/` (not
  committed). Not exercised: the page through the live head with the owner's own account (so the role of that
  account is unverified, though nothing here depends on it), a client-shaped stack (`render-env`'s test covers that no
  URL and no key are rendered), a phone.
- **A merge of upstream must keep** the mount lines in `api/server/index.js` and `routes/index.js`, the `memory` route in
  `client/src/routes/index.tsx`, the menu item in `AccountSettings.tsx`, `memoryBrowserEnabled` in
  `routes/config.js` and in `TStartupConfig`: a dropped one shows as a page that does not open, a menu without
  the entry, or an entry that never appears.
- **Its other write: the cleanup (2026-11-17, LOR-873; removing a memory, LOR-1077, is the first, above).** A panel on the person's own tab (`MemoryBrowser/CleanupPanel.tsx`) shows the
  last run of the cleanup of their archive (when, by hand or on schedule, what it archived and removed, the errors of a partial run, what
  it left for the next) and the next scheduled one, and a button that starts one. `GET` and `POST /api/memory-browser/cleanup`, behind
  the same `requireSection('memory')`, call the memory gate (`services/memoryCleanup.js`), never Hindsight: `TENANT_MEMORY_CLEANUP_URL`
  with the bank filled from the session user by `fillBank`, and `MEMORY_GATE_KEY` as the bearer. The verbs live in that file so the
  reader (`services/memoryBrowser.js`) still holds no verb but `GET`, which its spec keeps checking. Unconfigured is 404
  `MEMORY_CLEANUP_NOT_CONFIGURED` and the panel is not drawn; a gate that fails is 502 `MEMORY_UNAVAILABLE` and a start that fails says so;
  the gate's 409 is passed through, and the panel says "cleaned a few minutes ago" when no run is going (the gate refuses a start by hand for
  ten minutes after the last run). While a run is going the panel reads the status every 3 s, announces the change in a `role="status"`
  region, and refreshes the list when it ends.
  The group tab has no button: the group archive is cleaned by the schedule only. What a run does is `docs/servers/hindsight.md`,
  "Cleaning an archive".

## Memory keys and the remote memory path (2026-11-18, LOR-900)

A person's coding agents (omp, Claude Code, Codex), on this machine or another, reach that person's own Hindsight archive through the head's origin with a per-person **memory key** (`mk_` and 64 lowercase hex), with no new port. The memory gate (`packages/memory/gate.mjs`, outside the fork) is the only thing that holds and checks keys; the head manages them on the person's behalf and relays bytes.

- **The memory map (LOR-1076, `docs/design/DECISIONS.md` 2026-12-01).** Memoria opens on a Mappa tab on a desktop and on Elenco on a phone (`?view=map|list`);
  the team archive is the list alone. Five `GET` routes under `/api/memory-browser/map` (`services/memoryMap.js`), each on the signed-in person's own bank
  (never a parameter, an allowlisted query): `themes` (the memory gate's catalogue, `TENANT_MEMORY_GATE_URL` and `MEMORY_GATE_KEY`, `/themes/<bank>`), `themes/:id/entities`
  (the theme's entities from Hindsight's `/entities`, its links from `/entities/graph`, the theme of each from the gate's `/members`), `entities/:id/memories`
  (`/memories/list?entity_id=`), `memories/:id` (the memory, its entities and the memories that share them) and `search`. A level never sends more than 240 nodes
  and 600 links; an entity named by more memories than the biggest theme holds (the person's own name) is a hub and is left out everywhere. Entities are read whole
  once (13 pages on the owner's archive) and kept five minutes, the first read starting when the themes are asked for. Time windows cut memories exactly and
  entities and themes by the days they were first and last named (Hindsight keeps no count per day). The client draws one canvas on demand
  (`components/MemoryMap`): wheel, pinch, keys and buttons zoom, arrows walk node to node, and every level is also a list (`MapList`), which is the phone's page.
- **Management** (`routes/memoryBrowser.js`, `services/memoryKeys.js`, behind `requireSection('memory')`, `Cache-Control: no-store`): `GET /api/memory-browser/keys` answers `{ keys, bank, remotePath: "/api/memory/remote" }`, `POST` takes `{ name }` and answers 201 `{ key, token, bank, remotePath }` (the only time the token is seen), `DELETE /keys/:id` (id `^[a-f0-9]{8,32}$`, else 400) answers 204. They call the gate's `/keys/<bank>` with `MEMORY_GATE_KEY` at `TENANT_MEMORY_GATE_URL`; the bank is the session's (`bankFor`), never a parameter. Unset variables are 404 `MEMORY_KEYS_NOT_CONFIGURED`, a failing gate 502 `MEMORY_UNAVAILABLE`, the gate's 400, 404 and 409 (20 keys per bank) pass through. Since LOR-922 nothing in the head's client calls them: the panel "Connect coding agents" (`MemoryBrowser/KeysPanel.tsx`, next to the cleanup panel, `com_memory_keys_*`) is a link to Connections, Machines, and the keys are listed there as memory-only machines (see "Machines: pairing and the relay").
- **The proxy** (`routes/memoryRemote.js`, mounted at `/api/memory/remote` in `index.js`): relays only `/mcp/<seg>[/]` (normalised to the slash) and `/v1/default/banks/<seg>[/...]`; any other path is 404 and anything but `Authorization: Bearer mk_<64 hex>` is 401, both without contacting the gate, so neither a session nor the head's own gate key can be relayed. No JWT and no session: the key is the credential and the gate checks it, including that the bank is the key's own. Method, query and body pass unchanged; request headers lose hop-by-hop ones, `host`, `cookie`, `x-assistant-identity`, `x-memory-tags` and `x-forwarded-*`; the answer's status, headers (minus hop-by-hop) and body are piped, with 300 s to wait for the gate and 502 `MEMORY_UNAVAILABLE` when it does not answer. It uses `node:http`/`node:https`, not `fetch`, so a stream is real.
- **Why before the body parsers**: `express.json` would consume or reject the raw bodies the proxy must pipe, and the compression middleware would buffer an event stream (the MCP transport's SSE) that has to flow event by event. It is mounted ahead of both.
- **Tests**: `routes/__tests__/memoryKeys.spec.js`, `memoryRemote.spec.js` (a real gate on a loopback port, including an SSE answer), 

## Machines: pairing and the relay (2026-11-20, LOR-922)

A **machine** is a computer where a person's coding agents run, connected to the head with one key of its own that gives it the person's memory, skills, rules and connectors (`docs/design/DECISIONS.md`, 2026-11-20). This is the head's half: the records, the pairing that makes one and the relay a machine calls with its key, and the Connections page's Machines tab and wizard (below). The install script and the client are LOR-923 ("Machines: the client", below). Everything on the server is tenant-only code (`services/machines.js`, `services/relayPipe.js`, `routes/machines.js`, `routes/machinesRemote.js`, `middleware/limiters/machinePairLimiters.js`) and two models in `packages/data-schemas` (`Machine`, `MachinePairing`).

- **Records** (`Machine`): per person `{ id, name, os, hostname, createdAt, lastSeenAt, lastSyncAt, clientVersion, agents: [{ name, version, configured: { memory, skills, rules } }], receives: { memory, skills, rules }, keyHash, keyPrefix }`. `id` is a slug of the name when the machine is made (`work-laptop`, then `work-laptop-2`), unique per person by index and valid for `isMachineId` in `packages/core/library-layout.mjs` (a spec cross-checks it); it never changes on a rename, since it names the machine's notes in the library, its memory tag and its history. The key (`vm_` and 64 hex) is stored as its SHA-256 only, `select: false`, and no route returns it or its hash; `keyPrefix` is its first 11 characters, for the page. A machine is removed by deleting the row, which revokes it at once because the relay looks the hash up on every call.
- **Session routes** (`/api/machines`, `routes/machines.js`, behind `requireJwtAuth` and `requireSection('connections')`, `Cache-Control: no-store`): `GET /` lists the person's machines then their memory keys as memory-only machines (`memory-<gate key id>`, `memoryOnly: true`, `receives: { memory: true, skills: false, rules: false }`, `lastSeenAt` the key's last use; `memoryKeysAvailable: false` when the gate did not answer); `PATCH /:id` `{ name }` renames; `DELETE /:id` removes (a memory-only one is revoked at the gate, `keysRequest`); `POST /tickets` `{ name, receives?, replaces? }` makes a pairing ticket; `GET /requests` lists the requests waiting for the person with their code; `POST /requests/:id/approve|refuse`. The person is always the session's: another person's machine, ticket or request is a 404 with the same answer as one that does not exist.
- **Pairing** (`MachinePairing`, one row per ticket for its whole story, with only hashes of the ticket and of the poll token): a ticket (`vt_` and 64 hex, answered once) lasts ten minutes, is single use and at most three per person are open at a time (open tickets and requests still waiting; a fourth is 409 `TOO_MANY_TICKETS`; the count is taken after the insert, so two racing calls cannot both pass). `POST /api/machines/remote/pair` `{ ticket, hostname, os, agents }` spends the ticket with one atomic update (`open` to `requested`) and answers `{ code, pollToken }`: the code is 8 characters of an alphabet without I, L, O, 0 and 1, shown `XXXX-XXXX`, unique among the person's waiting requests; an unknown, spent, burned or expired ticket is one answer (404 `TICKET_INVALID`). A request waits ten minutes. The person approves or refuses it by its id in the list (`requested` to `approved` or `refused`, atomic and bound to the session's person, so another person's session finds nothing). `POST /api/machines/remote/pair/poll` `{ pollToken }` answers `{ status: 'pending' | 'refused' | 'expired' }`, or, to the one poll that moves the row from `approved` to `collected` within ten minutes of the approval, `{ status: 'approved', key, machineId, receives, base }` (`receives` is what the person ticked, which the client reads to know what to set up) (`base` is `DOMAIN_CLIENT`, else the request's own origin, plus `/api/machines/remote`). The key is made in that poll and is nowhere afterwards; a poll with an unknown, collected or too late token is `expired`. A refused or expired request burns the ticket (state `refused` or `burned`; a ticket makes one request, ever). With `replaces: 'memory-<id>'` (a memory-only machine, checked at the gate) the new key revokes that memory key once handed over. Rows are removed two hours after the ticket was made (TTL index).
- **Rate limits** (`machinePairLimiters.js`): the two machine calls with no session are limited by address and by the secret they carry (ticket: 5 in ten minutes; pair: 20 per address; poll token: 400, poll address: 600), through the same limiter cache as the login's.
- **The relay** (`routes/machinesRemote.js`, mounted at `/api/machines/remote` in `index.js` before the body parsers, as `/api/memory/remote` is, because bodies are piped and answers may be event streams): accepts only `Authorization: Bearer vm_<64 hex>`, looks the hash up (the same write stamps `lastSeenAt`), loads the person, and relays an explicit list: `memory/mcp[/<anything>]/` and `memory/v1/default/banks/<anything>[/...]` to the memory gate as the head (`TENANT_MEMORY_GATE_URL`, `Bearer MEMORY_GATE_KEY`, the **person's bank filled by the head** whatever bank segment the client wrote, `X-Memory-Tags: machine:<id>`); `skills/v1/library/...` to the skills service (`TENANT_SKILLS_URL`, `Bearer SKILLS_API_KEY`) for the library's own routes only (`skills`, `skills/<name>[/edit]`, `history`, `undo`, `rules[/<file>]`, the machine's own `machines/<its id>/notes`, `proposals[/<id>]`; the query keeps `name`, `limit` and `state`), with the person's signed identity (audience `skills`), `x-assistant-machine: <id>` and `x-assistant-agent: <name>` from the client's header of that name when it is `^[a-z0-9-]{1,32}$`, else `unknown`; and `skills/bundle` and `skills/mcp` (LOR-923, "Machines: the client"), and `POST status` `{ clientVersion, lastSyncAt, agents }`, which the client sends after a sync (a time in the future is now). Any other path or method is 404, before the key is looked at; no key, a malformed key, an unknown or removed one is 401 (`MACHINE_KEY_REQUIRED`, `MACHINE_KEY_INVALID`), and a path the machine was not given (`receives`: memory for memory, rules for rules and proposals, skills for the rest) is 403 `NOT_RECEIVED`. The upstream request is built from scratch: only `content-type`, `content-length`, `accept`, `mcp-session-id`, `mcp-protocol-version` and `last-event-id` of the caller's travel, so a cookie, an `authorization`, an `x-assistant-*` or `x-memory-tags` header of the caller never reaches an upstream, and neither does `x-forwarded-*`. This is also what keeps a caller from naming a machine to the skills service: only this relay sets `x-assistant-machine`, after the key named that machine.
- **What the relay also checks** (review of the first version): the person's **sections**, on every request, with `canSee` of `services/tenantAccess.js` (403 `SECTION_NOT_GRANTED` with the section name: `memory` for the memory paths, `skills` for every library path, the rules and the notes included, and for `skills/bundle` and `skills/mcp`, which serve skills and rules and so need either), so taking a section away stops keys that already work, and a ticket cannot ask for what the person cannot see (403 the same way; a ticket that does not say what it receives gets what they see, and is refused only when that is nothing). **Open streams** are asked again every 30 s (`options.recheckMs`): when the machine's row is gone or the person lost the section, both sides of the relay are closed (a revoked key counts as gone). **Bodies** are capped before anything is forwarded: 1,000,000 bytes for the skills service (the bundle and the MCP path too) and 10 MiB for the gate (their own limits), by `content-length` and by counting what arrives (413 `BODY_TOO_LARGE`, the upstream request aborted). **The library history** of a machine that does not receive the rules is read by the relay and returned without the commits of the always-on text (`rules(...)` subjects, the ops `rules`, `notes`, `propose`, `approve`, `refuse`). **Reserved ids**: `remote` is never a machine id (`/api/machines/remote` is the relay, mounted first, so a machine of that id could not be renamed or removed); a name that makes it gets `remote-m`. A ticket with `replaces` is 502 `MEMORY_UNAVAILABLE` when the gate does not answer.
- **The person's browsers from a machine (LOR-932, tenant-only)**: the relay also serves `GET /api/machines/remote/browser` (the machine's person's profiles, `{ profiles: [{ name, purpose, state }] }`, `state` `running`, `off` or `handoff`) and, for one of them, Chrome's DevTools endpoints under `/api/machines/remote/browser/<profile>/`: `json/version`, `json`, `json/list`, `json/new?<url>`, `json/close/<id>`, `json/activate/<id>` (GET, PUT or POST) and the WebSocket doors `devtools/browser/<id>` and `devtools/page/<id>`; any other path is a 404 before the key is looked at. Only a machine key (`Bearer vm_...`) is accepted: no session, no cookie. Each call checks, in this order, the key (401 `MACHINE_KEY_REQUIRED` or `MACHINE_KEY_INVALID`, a revoked key included), `browser.use` of the person (403 `BROWSER_NOT_GRANTED`, `can` of `tenantAccess.js`), and that the profile is one of the person's: the list is what the live service (`TENANT_BROWSER_LIVE_URL`) sends the person's own signed identity, the same one the head's browser panel draws, so a profile of another person answers 404 like one that does not exist. The call then goes to the broker (`TENANT_BROWSER_BROKER_URL`, loopback) as `/raw/<profile>/...` with `x-browser-gate-key` (`BROWSER_GATE_KEY`), the person's signed identity (audience `escalation`) and `x-assistant-machine: <machine id>` for the broker's audit line; the machine key never travels. JSON answers are buffered (30 s, 8 MB) and their `webSocketDebuggerUrl` and `devtoolsFrontendUrl` are rewritten to the head's public address (`DOMAIN_CLIENT` else the request's own) plus `/api/machines/remote/browser/<profile>`, with `ws`/`wss` to match; a tab's own `url` is left alone. A WebSocket upgrade (`attachBrowserUpgrade(server)` in `index.js`, beside the screen's) is joined to the broker's byte for byte once accepted, so no frame is read or capped, and it ends when the machine is removed or the person loses `browser.use` (rechecked every 30 s). Unset `TENANT_BROWSER_LIVE_URL`, `TENANT_BROWSER_BROKER_URL` or `BROWSER_GATE_KEY` is a 404 `BROWSER_NOT_CONFIGURED`; an unreachable service a 502 `BROWSER_UNAVAILABLE`. **A handoff (LOR-946)**: `/api/machines/remote/browser/<profile>/handoff` lets the machine's coding agent ask the person to take that profile's screen, with the same key, `browser.use` and own-profile checks in the same order (a profile of another person is a 404 like one that does not exist; a name the host's registry has but dispatch's `/handoff/<profile>` does not take, uppercase or `_`, is a 400 `INVALID_HANDOFF`). `POST { reason, page?, timeoutMin? }` (`reason` one line of up to 500 characters, `page` an http(s) URL, `timeoutMin` 1 to 60) calls `request_handoff` on dispatch's `/handoff/<profile>` through `TenantDispatchClient.machineHandoff`: the same `DISPATCH_HEAD_URL` origin and `DISPATCH_API_KEY` bearer the task panel uses, the person's identity signed for audience `dispatch` and `x-assistant-machine: <machine id>`, which dispatch reads on that surface alone. It answers 200 `{ granted: true, deadline }` or 200 `{ granted: false, reason }` in the service's own words (one handoff at a time on the box, the panel off, the profile not theirs); a malformed body is a 400 `INVALID_HANDOFF` with the reason, an unreachable dispatch a 502 and an unsignable person a 503 `HANDOFF_UNAVAILABLE`. `GET` says whether the person's handoff on the profile is still open: `{ open, heldBy, deadline, now }`, from the escalation service's `/head/screen/status` (`TenantEscalationClient.screenStatus`, which reads the handoff record itself, not the profile's laggy `state`), `heldBy` `machine` for one a machine's agent asked for, and `now` the head's own clock so the client tells an expiry from an answer without trusting its own. `DELETE` calls `end_handoff` as the same machine: `{ closed: true }` or `{ closed: false, reason }`. The gate is created with the person's user id and is not silent: it is pushed to their devices like any handoff. Any other method on that path is a 404.
- **Memory keys**: the memory page and `/api/memory/remote` are unchanged on the head's side; the gate's keys keep working there and are listed as memory-only machines. Removing the gate's key store, `/api/memory-browser/keys` and `/api/memory/remote` comes when every key has been completed or removed (clean cutover, a later card). `routes/memoryRemote.js` and the relay share `services/relayPipe.js`.
- **The Machines tab and the wizard (LOR-922)**: `client/src/components/Connections/machines/` and the tab bar `Connections/ConnectionsTabs.tsx`, from `GET /api/machines` (`api.ts`; the list is read once for the tab's count and every 30 s while the tab is open). The table (`MachinesTab`, `MachineRow`, the shared `Grid` with a `machines` column template) has Machine (the system and the day it was connected), Status (colour, icon and words, from `model.ts`'s `machineState`: **in sync** when it synced within the day and every agent it found has what the machine should receive; **needs attention** when one lacks something; **stopped** after a day without a sync; **not synced yet** for a machine that has not reported; **memory only** for a gate key), Agents as two-letter chips beside the agent's name, Receives, and Details, which opens a row with what is configured per agent, what it receives, the last sync and last seen, the client version, Rename (inline, the id never changes) and Disconnect (after a confirm; the key is revoked at once, a memory-only one at the gate). A memory-only row offers "Complete the connection", which opens the wizard with the key's name and a ticket carrying `replaces`. With no machine the tab is one sentence and the button. The wizard (`ConnectMachineWizard`, in the shared `TenantSettings/Wizard` frame, in the page and not a dialog, opened by `?tab=machines&connect=new|<memory-only id>`) has four steps: **name** and what it receives (three boxes, all on, one line of help each; a box the role cannot see, `memory` for `sees('memory')` and `skills` and `rules` for `sees('skills')`, is not offered and is sent as false); **command**, `sh -c "$(curl -fsSL <origin>/connect.sh)" -- <ticket>` from `POST /api/machines/tickets` (which answers the ticket and its `ticketId`, the id of its pairing row; each row of `GET /api/machines/requests` carries the `ticketId` of the ticket that spent it), with Copy, "Read the script" (a link to `<origin>/connect.sh`), the time the ticket expires (a timer set for that instant; once past, the step says so and offers a new command, which makes a new ticket), and a closed section of manual blocks per agent (`manual.ts`: the memory through `<origin>/api/machines/remote/memory`, the skills tree and the rules import, only for what was ticked; the key is a `<key>` placeholder, never a value); **approve**, which polls `GET /api/machines/requests` every two seconds (the brand mark while it waits, never a skeleton), picks the request whose `ticketId` is the ticket's (a name, which two tickets may share, is never how it knows), and shows its code large with Approve and "It is not mine" (`/approve`, `/refuse`; a request that vanishes after it was seen, or an approval that finds it gone, says it expired and offers a new command); **result**, which polls `GET /api/machines` every two seconds for the machine that is new since the wizard opened (its ids are frozen by `MachineWizardHost`) and has reported (`lastSyncAt`), shows what it set up per agent, and after 60 seconds without a report says the machine will show its agents after its first sync. The ticket lives in the wizard's state, not in the address: a reload starts over. The key never reaches the page at any step. Specs: `Connections/__tests__/machines.tab.test.tsx` (the tabs and the address, the row states, details, rename, disconnect, the empty and refused states), `machines.wizard.test.tsx` (the four steps against mocked routes, including an expired ticket, a refused request, a vanished request, two requests of one name and the 60-second wait), `machines.model.test.ts`, and 
- **The standing approvals and the lease card (LOR-1151)**: `Connections/access/ApprovalsBlock.tsx` lists the standing approvals at the top of the Access tab (`GET /api/tenant/settings/lease-approvals`, withdrawn with `POST .../:id/withdraw` after one confirm), and `Chat/Asks/LeaseFacts.tsx` is what `GateAsk` draws for a question that carries `lease` (key, host or repository, who asks, "Consenti una volta / per 30 giorni / Nega"), from `GET /api/tenant/asks`.
- **The Access tab (LOR-1150)**: `client/src/components/Connections/access/` (`api.ts`, `model.ts`, `AccessTab.tsx`), the last tab of Connections, drawn by the person's page (as "I miei accessi", their own rows) and by the administrator's Settings area (everyone's, for the keys they may see, per key and per person), from `GET /api/tenant/settings/access` (the proxy in `api/server/routes/tenantSettings.js`; `docs/servers/settings.md`). The head holds no rule: the service answers whose rows a person sees, and no value is in them.
- **The memory page has no keys card (LOR-922, LOR-1069)**: the card that linked to Connections, Machines went; the keys are in the Machines tab, and the Memoria section of Impostazioni holds the cleanup only.
- **The status body, disconnecting and what the details row asks (LOR-922)**. A client posts `POST /api/machines/remote/status` with its key, either the report or the cleanup notice (anything else in the body is refused 400 `INVALID_STATUS`):
  - report: `{ clientVersion?: string(<=64), lastSyncAt?: ISO time, agents?: [{ name, version?, configured: { memory, skills, rules, connectors? } }], skills?: { authored, agent, learned, vendored, product, team? }, revision?: string(<=64) }`. `skills` is the count of skills the machine holds by origin (authored = the person's, agent = written by its agents, learned = learned from chats, vendored = external sources, product = the product's): whole numbers 0 to 100000, the five origins all present or the body is refused; `team` (the team's skills marked for coding agents, LOR-923) may be left out by an older client and counts as 0. `revision` is the library revision the sync was made against, the `commit` of the newest entry of `GET /v1/library/history` (the library's head commit). Each field present is stored on the record (`skills`, `revision`, with `agents`, `clientVersion`, `lastSyncAt`) and shown by `GET /api/machines`.
  - cleanup notice: `{ disconnected: true }` (nothing else is read): the client has removed what it set up, because the person disconnected it (its next call was refused) or because `disconnect` ran on the machine. The row is deleted. A live key may send it; a **revoked** key is accepted for this body and for no other (any other body is 401 `MACHINE_KEY_INVALID`, as every other relay path is).
  - `DELETE /api/machines/:id` on a machine with a live key **revokes** it: `revokedAt` is set, the relay refuses the key from that moment, the row stays and `GET /api/machines` shows `revokedAt`, so the page says «Disconnected, files not cleaned up» until the cleanup notice arrives or the person deletes the row again (a second `DELETE` removes it). A memory-only machine is a gate key and is revoked and gone at once.
  - `GET /api/machines` also answers `rules: { openProposals, currentRevision }` (the person's open proposals from `GET /v1/library/proposals?state=open` and the library head commit from `GET /v1/library/history?limit=1`, asked with the person's signed identity; each is `null` when the skills service is not configured or does not answer), and each machine has `revokedAt`, `skills` (null until reported) and `revision` (null until reported). A machine is up to date with the rules when its `revision` equals `currentRevision`.
  - `GET /api/machines/:id/activity` answers `{ entries }`, what the machine wrote to the person's library: `GET /v1/library/history?machine=<id>&limit=20`, which the skills service filters by the `Machine` trailer (`packages/skills/library.mjs`, `library-http.mjs`; a malformed id is 400). 502 `SKILLS_UNAVAILABLE` when the service does not answer; another person's or a memory-only machine is 404.
  - `DELETE /api/machines/tickets/:ticketId` (the id `POST /tickets` answers) burns an unspent ticket, or one whose request still waits, so its code cannot be approved: 204, or 404 for another person's or an already used one.
  - **Hook switches and states (LOR-944)**. `Machine` also holds `hooks` (a map of hook id to boolean; an id that is absent is on, so a machine made before the switches has every hook on), `hooksChangedAt` and `hookStates` (`[{ agent, hook, state }]`). The ids are `reflect-gate`, `gmail-format-guard` and `ui-render-reminder`; the client's own session-start sync is not one of them and cannot be switched. `GET /api/machines` shows every machine with `hooks` (every id as a boolean), `hookStates` and `hooksChangedAt`. `PATCH /api/machines/:id/hooks` `{ hooks: { <id>: boolean } }` (the session, `connections`) sets the ids named and stamps `hooksChangedAt`: 400 `INVALID_HOOKS` for an unknown id, a value that is not a boolean or an empty object, 404 for another person's, a disconnected or a memory-only machine; it answers the machine's view. The status report gains `hooks?: [{ agent, hook, state }]` (at most 24; `state` is `installed`, `edited`, `off`, `absent` or `skipped`): an entry with an agent, hook or state this head does not know is dropped and the first of a pair wins, a list that is too long or not a list is 400, and a status without `hooks` leaves what is stored. `GET /api/machines/remote/settings` (any live key, not tied to a flag) answers `{ hooks: { <id>: boolean } }` with every id; it is its own route because the bundle can answer 304, or 403 for a machine given neither skills nor rules.
  - **Hook settings in Vera (LOR-945)**. A person's hook settings are one `HookSettings` row (`user`, `tenantId`, `gmail.typedClosingServers`: Vera connector names, `^[a-z0-9][a-z0-9-]{0,62}$`, at most 20, written once; the model is in `packages/data-schemas`), for all of their machines. `GET`/`PUT /api/machines/hook-settings` (the session, `connections`) read and store them as `{ gmail: { typedClosingServers }, updatedAt }` (empty and `updatedAt: null` while there are none; 400 `INVALID_HOOK_SETTINGS` for a bad name or more than 20, nothing stored). `GET /api/machines/remote/settings` also answers `hookSettings: { gmail } | null`. `POST /api/machines/remote/settings/adopt` `{ hookSettings }` (a key) stores a machine's own `hooks.json` only when the person has no settings (one atomic upsert with `$setOnInsert`, so two machines offering at once cannot both win): `{ adopted: true|false }`, 400 `INVALID_HOOK_SETTINGS` for a body that is not the shape, 405 for anything but a POST.
- **Tests**: `routes/__tests__/machines.spec.js` (a real in-memory MongoDB and loopback gate and skills service: ticket single use and expiry, the limit of three, approval bound to the person, the key handed over once, the relay's refusals and what it forwards, the status), `machinesRemote.limits.spec.js` (the limiters), `memoryRemote.spec.js` (unchanged, still passing on the shared pipe); `packages/skills/library-http.test.mjs` for the machine's agent actor.

## Machines: the connectors (2026-11-21, LOR-936)

Vera is the one source of a person's MCP connectors: a connector is added, signed in to and removed in Vera (the Connections page), and a connected machine's coding agents get the same connectors, under the same names. The name is `<service>-<whose>` (`linear-acme`) and is identical in Vera and on the machine; the product depends on no connector name except the feature servers it already requires by name. This is the head's half (`services/machineConnectors.js`, `services/tenantMcpCall.js`, the relay's `connectors` routes) and the Settings service's (`packages/settings/machine-connectors.mjs`); the client's is "Machines: the client" below.

- **A fourth flag, `connectors`** (`receives` and each agent's `configured`, `services/machines.js` `FLAGS`, `packages/data-schemas` `Machine` and `MachinePairing`, default `false` in the schema): the wizard's step one ticks it with the other three. A machine made before it existed has no value, which reads as `false` (`receivesView` answers every flag as a boolean, so `GET /api/machines` never omits it); it does not receive connectors until it is connected again (there is no route that changes what a connected machine receives). Within a ticket that names its `receives`, `connectors` is **off unless named** (`OPT_IN`), so a page from before the flag asks for what it always did; a ticket that names nothing gets everything the person can see, connectors included. The section grant is the Connections page's (`SECTION_OF.connectors = 'connections'`): a person who can reach `/api/machines` at all can give them, and the relay re-checks it on every call like the others.
- **Which connectors a person has** is the Settings service's answer, asked on every call as the person the machine's key names (`GET /v1/machine/connectors`, bearer `SETTINGS_API_KEY` and the signed identity, audience `settings`; no capability is needed): the servers of the tenant file that are **not** an installation service or a browser mount (`isOwnService`: dispatch, skills, artifacts, watch, pages, the memory mounts and `browser`/`browser-<profile>` keep their own doors on a machine), that the person **reaches** (`canReachServer`: a personal connector is its owner's alone, a shared one is the roles' `connectors` list) and that **at least one voice the person may use mounts**. Each comes with those voices `{ id, label, client, deny, keep }`. `client` is read through one helper, `clientOfVoice(tenant, voiceId)` (today: the voice's memory mount carries a `client:<x>` tag, the rule of `isClientVoice` in `personal.mjs`; the one place to change when the tenant file says it on the voice), `null` for a voice that is the person's own. Spec: `packages/settings/machine-connectors.test.mjs`.
- **The list** (`GET /api/machines/remote/connectors`, a key): `{ connectors: [{ name, title, voices: [{ id, label, client }] }] }`, only the connectors the head itself has (`getMCPSetupData`: one the tenant file names that the head has not applied yet is not offered), `title` the connector's own title or its name, never a tool list, a `deny` or a `keep`. Refusals, in this order: 404 for any path under `/connectors` that is not served, 405 for another method, 401, 403 `NOT_RECEIVED` (`needs: 'connectors'`), 403 `SECTION_NOT_GRANTED`, then 404 `CONNECTORS_NOT_CONFIGURED` (the installation has no Settings service), 502 `CONNECTORS_UNAVAILABLE`.
- **The MCP endpoint** (`POST /api/machines/remote/connectors/<name>/mcp`, a key): Streamable HTTP, stateless, JSON answers only (no event stream, no session; `GET` and `DELETE` are 405), a body of up to 4 MB. `initialize` (echoes a protocol version it speaks: 2025-11-25, 2025-06-18 or 2025-03-26, else the newest), `ping`, `tools/list`, `tools/call`; notifications are accepted with a 202; a batch of up to 32 is answered as an array. Any other method is `-32601`. **It is the head's own connection as the person**: `tools/list` is `connect()` and `tools/call` is `invokeTool()` of `services/tenantMcpCall.js` (the code the connector wizards' Check step uses, moved there; the Check route still passes its spec), so an http connector, one that runs in the head's image and one each person signs in to with their own account all work alike, and **no credential of a connector ever leaves the head**. The call returns the tool's raw MCP result (`content`, `structuredContent`, `isError`), not the text formatted for a model. A connector the person needs to sign in to answers `-32000 Sign in to this connector first.` to `tools/list` and an error result to `tools/call`; what a failing server said is never relayed or logged (the class of the failure is). A call is cut at 120 s.
- **Re-checked on every call**: the key (a removed machine is refused at once), the flag, the person's section, and the connector list itself (a connector removed from the tenant file, a role that lost it, a voice that no longer mounts it: 404 `NOT_FOUND`, the same answer as for one that never existed, before any connection to the connector is made).
- **Tools no voice holds**: a tool is held when at least one voice of the person that mounts the connector holds it, by that voice's list for the server (`keep`, which names tool keys `<tool>_mcp_<server>`, wins over `deny`, which names bare tool names; the rule the agent sync applies). A tool no voice holds is not in `tools/list` and `tools/call` answers `-32602 Unknown tool` without calling it. The same goes for a tool the head's tool policy **denies outright** (`endpoints.agents.toolApproval.deny`, from a server's `approval.deny`: a block whatever the mode); one that only **asks** goes through, since the machine's agent asks. The rule is written twice, because the head cannot import the Settings package: `holdsTool` in `services/machineConnectors.js` (what the relay applies) and in `machine-connectors.mjs`; each has a spec.
- **No approval card on a machine** (the owner's decision, `docs/design/DECISIONS.md` 2026-11-21): a voice's write tools ask for the head's card, a machine's do not; the coding agent's own permission prompt confirms what it is about to do.
- **Tests**: `routes/__tests__/machinesRemote.connectors.spec.js` (the list, the refusals in order, `tools/list` and `tools/call` against a fake MCP manager, the hidden tools, sign-in, errors, batches, a connector taken away between two calls), `machines.spec.js` (the flag), `tenantConnectorCheck.spec.js` (unchanged, still passing on the shared module).

## Machines: the keys (2026-12-01, LOR-975, LOR-976, LOR-977)

A connected machine reads the keys it is granted, by name, through the head (`docs/design/DECISIONS.md`, 2026-12-01; the Settings service's half, `secrets:` and the audit, is `docs/servers/settings.md`, "Machine keys"). The head holds none of them and decides nothing: `services/machineSecrets.js` carries each call to the Settings service as the person the machine's key names and with the machine's id, and the service answers from the tenant file's `secrets:` section. The relay's routes (`routes/machinesRemote.js`), each behind the machine key, looked up on every call, so a revoked machine is refused from that moment exactly as on the connectors; a path that cannot be a key name is a 404 before the key is read:

- `GET /secrets`: `{ secrets: [{ name, kind, note, path }] }`, the keys whose `machines` list this machine and whose `owner` is the person.
- `POST /secrets/<name>/lease`: `{ ttlSec? }` (no other field; the machine id and the person are the key's) answers `{ name, kind, type, path, value, lease: { id, expiresAt } }`, `Cache-Control: no-store`: a short lease from the secrets broker (LOR-1149, `docs/servers/secrets-broker.md`) with the value it hands back. `DELETE /secrets/leases/<id>` gives it back when the command that read the key has ended (`{ released }`). A 429 `TOO_MANY` is a machine holding 32 live leases.
- `GET /secrets/<name>`: `{ name, kind, type, path, value, lease }`, `Cache-Control: no-store`, the same under a lease the client does not give back (what a client older than 1.8.0 calls). A key not granted to this machine and person is a 404 that looks like a name that does not exist; one with no value is a 409 `NOT_SET`; the installation's own credentials are a 403. The value is in no log line, in no header and in nothing the head keeps; a spec holds it to that.
- `PUT /secrets/<name>`: `{ value, note?, kind?, path? }` (any other field is a 400, and the machine id is the key's, never the body's; at most 64 KB of body, the Settings service takes 16 KB of value). It sets the value from a machine whose person holds `secrets.write` (else 403), and a new name is owned by that person and granted to that machine.

The statuses the service answers on purpose (400, 403, 404, 409, 413, 422, 429) are relayed with their code upper-cased and their sentence; any other answer, a service that is down or one that answers something unexpected is a 502 `SECRETS_UNAVAILABLE`, an install with no Settings service a 404 `SECRETS_NOT_CONFIGURED`. A new capability, `secrets.write`, is in the head's `tenantAccess.js` table and the People view's list, with its labels in both locales.

The client's half is `packages/connect/vera.mjs` (client 1.6.0; since 1.8.0 it reads every key under a lease and gives it back when the command has ended: `secret get` and `secret file` at once, `secret run` and `env with` when the child ends, a refusal or a command that cannot start included; a head that does not answer the give-back leaves the lease to its own end, a minute or two). It keeps no value: each command asks the head, uses the value and lets it go; if the head is down the keys are unavailable.

- `vera secret list`: name, kind and note of each granted key.
- `vera secret get <name> [--show]`: the value and a newline on standard output, for `$(...)`. When standard output is a terminal it refuses (exit 2, before asking the head) unless `--show`.
- `vera secret run <name>... -- <command>`: reads every key first (one refusal runs nothing), then runs the command with each as a variable: `linear-vortex` is `LINEAR_VORTEX`, and a `kind: env` key adds its `KEY=value` lines (`export`, `#` comments and one pair of quotes understood, no expansion). A key may not set what a child loads, runs or looks for: `PATH`, `HOME`, `SHELL`, `IFS`, `PROMPT_COMMAND`, `BASH_ENV`, `BASH_FUNC_*`, `ENV`, `NODE_OPTIONS`, `NODE_PATH`, `LD_*`, `DYLD_*`, the `PYTHON*`, `PERL5*`, `RUBY*` and Java option variables, `GIT_SSH*`, `GIT_CONFIG*`, `GIT_EXEC_PATH`, `GIT_ASKPASS` and `SSH_ASKPASS`. A signal sent to the client reaches the child, and a child that ends later than its own shutdown is left to; only `env with` kills one that has not ended ten seconds after a signal. Nothing is written to disk; the exit code is the command's (128 plus the number for a signal that ended it, 127 when it does not exist).
- `vera secret file <name> <path>`: a file of mode 0600 (made 0600 before it holds anything) for a tool that only reads a file.
- `vera secret set <name> [--note <text>] [--kind env] [--path <file>]`: the value is read from standard input and nowhere else (a terminal on standard input is refused, so nothing is typed where it would echo or land in `argv`); a trailing newline is dropped. The head makes the name and grants it to this machine, or replaces the value of one the machine is granted.
- `vera env with <name> -- <command> [--force]`: writes an env key to the `path` it carries as a 0600 file, runs the command, and removes the file when it ends: after a failing command, one that does not start, and on SIGINT, SIGTERM, SIGHUP, SIGQUIT or SIGUSR2, which are watched before the file exists and passed to the child (a child that has not ended ten seconds after one is killed); a last `exit` handler covers the rest. The path must be absolute or `~/`, name an env file (`.env`, `.env.*`, `*.env` or `.dev.vars`) and, once its folder is followed to where it really is, lie inside the home folder; the head cannot make it write anywhere else (`vera secret file` writes any path you name). A file already there that is not what the head holds is the person's: it is refused unless `--force`; the same text is a leftover of a run that was killed (SIGKILL cannot be caught) and is taken over.

## Machines: everyone's, for the administrators (2026-11-21, LOR-932)

`GET /api/tenant/machines` (`routes/tenantMachines.js`, mounted beside `/api/machines`, behind `requireJwtAuth`, `no-store`, tenant-only) answers `{ machines: [{ ...machineView(machine), owner: { email, name, avatar } }] }` for every row of `Machine`, all people, revoked ones included, newest first, no memory-only keys and no key or hash (`listAllMachines` in `services/machines.js`; a machine whose person is gone has `owner: null`). It is read-only and takes `users.manage`, not `settings.read` and not the `connections` section: a machine exposes a person's host name, operating system and agents, which is people-management data, the same capability that lists everyone in People and roles, while `settings.read` is held by read-only viewers of configuration and would leak it. `/api/machines` stays the person's own. Spec: `routes/__tests__/tenantMachines.spec.js`.

## The People view reads (2026-11-21, LOR-932)

`routes/tenantPeople.js` at `/api/tenant/people` (tenant-only, behind `requireJwtAuth`, `Cache-Control: no-store`, 403 `{ code: 'FORBIDDEN' }` without the capability) gives the Settings People view what only the head knows about a person:

- `GET /profiles` (`settings.read`): `{ people: { "<lowercase email>": { name: string | null, avatar: string | null } } }` from the `User` model, 500 people at most. `avatar` is passed only when it is an `https://` address or a path under `/images/` (`avatarOf` in `services/tenantAvatars.js`, shared with the machines list), otherwise `null`.
- `GET /memory-counts` (`users.manage`): `{ available: boolean, counts: { "<lowercase email>": number | null } }`, the number of memories in each person's own bank and never any content: `countMemories(user)` in `services/memoryBrowser.js` (one `limit=0` read of `/memories/list`, its `total`; `null` on any failure, 3 s per read), run four people at a time within 8 seconds in all, so a person whose count did not arrive is `null`. `available` is `false`, with every count `null`, when the deployment has no memory (`TENANT_MEMORY_URL` or its key unset).

The skills service's `GET /v1/team/catalog` (proxied at `/api/tenant/team-skills/catalog`, `docs/skills.md`) also carries `sources`, the people's external skill sources, so no route of its own is added. Spec: `routes/__tests__/tenantPeople.spec.js`.

## Machines: the client (2026-11-20, LOR-923)

What runs on the person's machine: `packages/connect` (`@assistant/connect`), plain Node ESM with nothing but Node 20's standard library, since it
runs on machines with nothing else installed. `vera.mjs` is the whole client in one file and `connect.sh` the POSIX installer. The head serves
both from its own image, which carries them at `/app/connect` (`deploy/overlay/stage.mjs` copies them from `packages/connect`, `Dockerfile`), so a machine gets
the client of the version the installation runs, from no checkout.

- **Serving** (`routes/connectAssets.js`, tenant-only, mounted in `index.js` beside the relay, no session): `GET /connect.sh` and `GET /connect/vera.mjs`,
  `Cache-Control: no-store` (the client also carries a strong `ETag`, the quoted sha256 of its text, and answers 304 to a matching `If-None-Match`), `nosniff`, 404 when the files are not in the image. `connect.sh` is served with the installation's own address
  (`DOMAIN_CLIENT`, else the request's own, only when it is a plain `http(s)` host) written over its one `@ORIGIN@` placeholder, which is how the
  wizard's command (`sh -c "$(curl -fsSL <origin>/connect.sh)" -- <ticket>`) needs no origin argument. Spec: `routes/__tests__/connectAssets.spec.js`.
- **`connect.sh <ticket>`**: refuses root, a malformed ticket and a Node older than 20 (one sentence, exit 1); downloads `vera.mjs` from the same origin to
  `~/.local/share/vera/vera.mjs`, writes `~/.local/bin/vera` (two lines, with the absolute path of the `node` that passed the check) and runs
  `vera connect --origin <origin> --ticket <ticket>`. It never uses sudo.
- **`vera connect`** detects omp, the only coding agent the client sets up (`~/.omp/agent`, or `PI_CODING_AGENT_DIR`, or `omp` on the PATH; a version only when the binary
  answers `--version` within 3 s), calls `POST /pair` with the
  ticket, the hostname (`--name` overrides it), the OS and the agents, prints the code in large letters and plainly with the page to approve it on, and
  polls `POST /pair/poll` every 2 s for up to 10 minutes. It stores `{ origin, machineId, key, receives }` in `~/.config/vera/machine.json` (0600, its
  directory 0700), then runs `sync` and `install`. Connecting again on a connected machine undoes the old setup and revokes the old key at the head (`{ disconnected: true }` with it), but keeps the wrapper and `vera.mjs` that `connect.sh` just wrote: they are removed only by `disconnect` and when the key is revoked. `--force` lets `install` replace an omp memory setting the person already has.
- **`vera sync [--quiet] [--force]`**: one `GET skills/bundle` with `If-None-Match`; an unchanged revision moves nothing. Otherwise it writes
  `~/.local/share/vera/tree.<revision>/skills/<name>/...` (every file of the skill's folder as the bundle carries it, text or base64; files 0444, those under `scripts/` 0555, directories 0555, a path outside the skill refused) and `rules.md` (profile, rules,
  writing, then this machine's notes, each under a heading), swaps the `current` link in one rename, removes the other trees (omp reads the tree through its `skills.customDirectories` entry). Then `POST status` `{ clientVersion, lastSyncAt, agents, skills: { authored, agent,
  learned, vendored, product }, revision }`. A 401 runs `disconnect --local`. `connect`, `sync`, `install` and `disconnect` take one lock (`~/.local/share/vera/lock`, made exclusively, holding a pid and a time; a stale one is taken over under a second exclusive file, so two processes that find it together cannot both get it) and every manifest read and write happens inside it; a quiet sync that finds it held leaves it be, so `--quiet` never fails an agent's session. A name is written once (the first skill of a name wins) and the status counts what was written. A skill an agent writes into a folder of its own is not looked at: omp reads Vera's tree directly and Vera links nothing into another agent's folder (client 1.7.0 dropped the LOR-929 adoption of skills left in `~/.claude/skills` and `~/.codex/skills`; the backups it made under `~/.local/share/vera/adopted/` stay where they are). **The client keeps itself at the installation's version (LOR-931)**: at the end of a sync that got 200 or 304 from the bundle (after the status post), it asks `GET <origin>/connect/vera.mjs` with `If-None-Match` (the ETag it stored, sent only while the installed file still hashes to it). On a 200 it refuses a download over 2 MiB, not UTF-8, without the `#!/usr/bin/env node` first line or without `export const CLIENT_VERSION`; one identical to the installed file only records the ETag; otherwise it writes a temp file in `~/.local/share/vera/`, runs `node --check` on it and then `node <temp> help` (exit 0 and output starting with `vera `, so a client that parses but cannot start never lands), keeps the old one as `~/.local/share/vera/vera.mjs.prev` (the previous `.prev` is overwritten), gives the new one the installed file's mode and renames it over `~/.local/share/vera/vera.mjs`, so the next invocation runs the new client (no re-exec). Only that installed file is replaced (never the module a checkout or a test runs from; a missing or linked file is left alone). A failure never fails the sync: a quiet sync says nothing, otherwise one line `Client not updated: <why>.`; success says `Client updated to <version>.`. Tests: `packages/connect/vera.update.test.mjs`.
- **The bundle** (`GET /api/machines/remote/skills/bundle`, answered by the skills service at `/v1/library/bundle`, `packages/skills/library-bundle.mjs`): this
  machine's view and nothing else: the person's skills with `agents: true` and `machines` absent or naming this machine (every regular file of the skill's folder, no dotfile or symlink), the product's `shared` and
  `worker` skills (`origin: product`), the three rules files and this machine's own notes, each only when the machine receives skills or rules. `revision` is
  the first 12 characters of the SHA-256 of that content (the name of the tree the client writes), `library` is the head commit of the person's library (the newest entry
  of `GET /v1/library/history`), which the client reports in its status as `revision`, and the ETag covers both: a change anywhere in the library is a new answer with the
  new head (the tree is not rewritten when its content did not change), and nothing changed is a 304. The machine comes from `x-assistant-machine` and what it receives from
  `x-assistant-receives`, both set by the relay after the key was checked, so a request cannot ask for another machine's or person's view. The relay forwards
  the caller's `if-none-match` for this path only. A vendored library skill (`origin: vendored:<source>`, LOR-921) is in it like any
  `agents: true` skill, and so is a team skill marked "Also for coding agents" (`metadata.agents: true` in its file, `agents` in the team routes' PUT body, off by default; origin `team`, counted
  as `team` in the status). A name is in a bundle once, in the head's own order: the product's skill, then the team's, then the person's; the one dropped is listed in the bundle's `skipped`
  (`{ name, origin, reason }`) and the client says so.
- **The MCP server** (`POST /api/machines/remote/skills/mcp`, `/v1/library/mcp`, `packages/skills/library-mcp.mjs`): `skills` (it was `vera-skills`) with `list_skills`,
  `get_skill`, `write_skill` (with `files`, the skill's whole folder besides SKILL.md, as the run tools take it; the relay and the service take a body of up to 6,000,000 bytes on the skills paths for it), `edit_skill`, `delete_skill`, `skill_history` and `propose_rule_change` (a machine may target its own `machines/<its id>/notes.md` and the rules files, never another machine's notes; the library refuses it for the HTTP route too), each the library's own function as the machine's agent
  (`x-assistant-agent`), so the lint, the daily budget and the rule that an agent proposes changes to the always-on text are the library's. A refusal answers
  with the lint's reasons. Stateless. A write says it reaches the machine at the next sync: the server cannot start a sync on the machine.
- **`vera install`** (run by connect, safe to run again) configures each agent found and writes every change into `~/.local/share/vera/manifest.json` with the exact
  text it added: omp (`skills.customDirectories`, the `@~/.local/share/vera/current/rules.md` import in `AGENTS.md` inside `<!-- vera:begin -->` ... `<!-- vera:end -->`,
  `memory.backend: hindsight` with `hindsight.apiUrl`, `apiToken`, `bankId: default` and `scoping`, `skills` in `mcp.json` whose key is read by `vera auth-header` 
  a hook in `hooks/post/vera-sync.js`). Claude Code and Codex are not set up (client 1.7.0, LOR-1114: omp is the only coding agent); see "Omp only" below. What the
  person did not tick at pairing is skipped. A timer every 10 minutes: a systemd user timer when `systemctl --user` works, a launchd agent on macOS, else a sentence.
  The `<key>` in the manual blocks of the wizard is this client's key file; the paths the blocks name (`~/.local/share/vera/current/skills`, `.../current/rules.md`,
  `~/.config/vera/machine.json`) are the client's, and `machines.model.test.ts` pins them.
- **Files are edited by exact text**, so the undo is exact: a marked block, an inserted line, a replaced line, an appended table, and for JSON the original bytes plus
  the keys added. omp's `config.yml` is patched in place (block style only; a flow mapping or CRLF is refused with a note, never guessed), not written with `omp config set`,
  which rewrites the whole file (measured on omp 19.0.1: a comment and an unknown key were dropped). A real skill directory or a server of the same name that was not made by
  this client is never replaced and is reported; so is an omp setting the person already has with another value (`memory.backend`, `hindsight.*`): the whole group is left alone unless
  `--force`, and `disconnect` puts the old line back. JSON files are edited as text too: a hook or a server is inserted after the last one in the file's own indentation and removed by a
  cut that takes its comma with it, so what else is in the file, and how it is laid out, stays. A secret goes into a temp file made exclusively at 0600 and is given its final mode only after
  it is written (a link left where the temp file goes is replaced, never written through), and the file's old mode is recorded first. A file the person changed after install keeps their change
  when the client's part is removed. `connect.sh` downloads with `--proto =https` (`=http` for an `http` origin), refuses any redirect, and is one function called on its last line.
- **`vera status`**, **`vera disconnect [--local]`**: status prints what is configured, the last sync and the revision; disconnect tells the relay first (`POST status
  { disconnected: true }`; when the relay cannot be reached nothing is removed and the sentence names `--local`), then removes everything in the manifest, the tree, the state, the
  key file, the wrapper and the client, and the directories it made.
- **Generic hooks and the browser door (client 1.2.0, LOR-932)**. `vera install` also installs three hooks, as copies (omp skips a symlinked hook) recorded in the manifest like every other file, so `disconnect` removes exactly them
  and a hook the person edited after install keeps their edit. Their sources are `packages/connect/hooks/`, product-neutral (no person, account or machine); because the head serves `vera.mjs` alone, `embed-hooks.mjs` embeds
  them in `vera.mjs` between two markers (`node packages/connect/embed-hooks.mjs` rewrites the region, `--check` fails when it is stale, and `vera.hooks.test.mjs` runs that check). **`reflect-gate`** (a nudge, once per session, when a run hit friction: two tool errors,
  a repeated call, a correction, or "write this down"; it points at the person's Vera skills through the `skills` tools, so it is installed only on a machine that receives skills or rules; `VERA_REFLECT_OFF` turns it off for an automated pass), **`ui-render-reminder`**
  (once per session, on the first edit of a UI file: render it and look before claiming it works) and **`gmail-format-guard`** (a Gmail draft or send must be `body_format: "html"`, and a body that types its own closing (a sign-off line and a name) is refused,
  `include_signature: false` included since client 1.5.1 (LOR-981), because Gmail's compose window puts the account's signature back when the draft is opened and the closing came out twice; a server whose signature carries no name, such as a shared mailbox signed with a logo, is listed in the machine's own
  `~/.config/vera/hooks.json` as `{"gmail": {"typedClosingServers": ["<server>"]}}` and may type its closing). They go to omp's `hooks/post/*.ts` (before client 1.7.0 Claude Code and Codex got Python and shell twins of them, wired in their own files; those are gone). A file of the same name the person already has (or a link) is left as it is, with a note.
- **The browser door** (`vera browser list|url|door`, client 1.2.0, LOR-932): a person's Vera browser profiles are driven by their coding agents on this machine through a local address. `vera browser list` asks `GET /api/machines/remote/browser` with the machine key;
  `vera browser url <profile>` (the profile must be in that list) prints `http://127.0.0.1:<port>/<token>`, the value an agent puts in `app.cdp_url`. One port per profile, kept in the state file under `browser.ports`, the first free one of 9300 to 9399 that no
  other profile holds and nothing listens on; the token is per machine, in `~/.config/vera/browser-door.token` (0600, removed by `disconnect`). `vera browser door` is the long-running process behind those ports, installed by `vera install` as a user service next to
  the timer (`vera-browser-door.service` with `Restart=always`, or the `io.vera.browser-door` launchd agent), recorded in the manifest and removed by `disconnect`; it picks up a port added by a later `url` within two seconds and exits when a sync replaces the client
  so the service manager starts the new one. It answers only to `127.0.0.1`, `localhost` or `[::1]` as the Host, takes the token as the first path segment or as a bearer (compared in constant time) and refuses anything else itself, one sentence naming `vera door`. It forwards HTTP
  to `<origin>/api/machines/remote/browser/<profile>/...` with the machine key (never the door's token), rewrites the head's addresses in the `/json` answers (`ws://`, `http://`, the frontend URL's `ws=`, relative ones) to its own, answers a JSON call within 30 s or with a 502, and
  pipes a WebSocket upgrade byte for byte after the head accepts it (no frame is read or capped). A head's refusal comes back as it is. The chain's other hops are in the browser docs (`docs/servers/browser.md`).
  **`vera browser handoff <profile> "<reason>" [--page <url>] [--timeout-min N]` (LOR-946, same release)** asks the head's `POST .../browser/<profile>/handoff`, prints that the owner was notified, then asks `GET` every 2 s (five failed asks in a row end the wait with exit 1 and name the `--end` command) until `open` is no longer true with `heldBy` `machine`. Exit codes are `worker-handoff`'s: 0 the handoff ended (the owner answered or it was closed; a word to take a new snapshot is printed), 2 refused (the head's reason on stderr) or a usage error (no reason, `--timeout-min` outside 1 to 60, a `--page` that is not http(s), a profile that is not the person's), 3 it ended at or past its deadline by the head's clock, 1 anything else. `vera browser handoff --end <profile>` calls `DELETE` and closes the one this machine opened (0, or 2 with the reason when none is). `parseArgs` takes `page`, `timeout-min` and `end` as value flags, and splits `--name=value` at the first `=` only so a URL keeps its own.
- **The connectors (client 1.3.0, LOR-936)**. The two entries above are renamed: **`memory` and `skills`** replace `vera-memory` and `vera-skills`, and the entries an earlier client wrote are removed through the manifest, exactly as recorded, at the next `sync` or `install` (a sync runs the migration first). When the machine receives connectors (`receives.connectors` in `machine.json`, from the approval; a machine paired earlier has none until it is connected again), every `sync` asks `GET /api/machines/remote/connectors` after the bundle (also when the machine receives neither skills nor rules), keeps the last good list in the state file (names and voices, no secret) and writes each connector **under its Vera name** into omp, pointing at `<origin>/api/machines/remote/connectors/<name>/mcp`, with the same auth as `skills`: omp `mcp.json` with `Authorization: !<vera auth-header>`. Where it goes follows the voices the head names: a connector with at least one voice of the person's own (`client: null`) goes to **user scope**, for every project; one whose voices are all a client's goes **only into the folders this machine maps to that client** (`vera folders add <client> <path>`, `remove`, `list`; kept as `folders: { <client>: [path] }` in the 0600 `machine.json`; a change takes effect at once, from the cached list, with no network). Project scope is the mapped folder and every git checkout below it (a directory with a `.git`, five levels down at most, dot-directories and `node_modules` skipped, nothing inside a checkout already found, 200 at most): `.omp/mcp.json` for omp (`!<vera auth-header>`, so **the project file never holds the key**). A project file git tracks belongs to everyone who clones the repository, so it is never written: omp is skipped there with a note. A file this client creates or edits in a checkout, when git does not track it and `.gitignore` does not already cover it, gets a line in that checkout's `.git/info/exclude` (reversible, in the manifest). Entries merge with what the file holds and a name this client did not write is never touched: a same-named entry that is not ours is left and noted. A connector that is gone from the head's list (or no longer qualifies for a place: its voices changed, a folder was unmapped, a checkout vanished) is removed from every file it was written to at the next sync; a 403 `NOT_RECEIVED` or `SECTION_NOT_GRANTED` or a 404 `CONNECTORS_NOT_CONFIGURED` removes them all, while a 5xx or a network failure leaves everything as it is. `memory`, `skills` and `browser*` are never written as connectors. `vera status` lists the connectors written and where, and the folders mapped. On a machine the agent's own permission prompt confirms a write; Vera's approval card is not asked (`docs/design/DECISIONS.md`, 2026-11-21).
- **Every worktree of a mapped checkout (client 1.4.0, LOR-938)**. The walk above finds checkouts in the mapped folder; each one it finds (and a mapped folder that is itself a checkout) also brings every worktree `git worktree list --porcelain` reports for it, wherever that worktree lives: under a dot-directory the walk skips, or outside the mapped folder altogether, where the agents usually make theirs. A bare or prunable worktree is skipped, and so is one whose directory or `.git` is gone, so a writer never makes a deleted worktree's directory again; a locked one is kept. `worktree list` runs once per repository in a reconcile, and worktrees do not count against the walk's 200. All worktrees of a repository share one `info/exclude`, so its line is one manifest entry per exclude file and path that lists the checkouts needing it: written once, kept while any of them still does, removed with the last (an entry a 1.3.1 client wrote is read as one claim and rewritten at the next sync). A worktree that goes away is retired through the manifest like any place that left. Connecting a machine that is already connected keeps its folder mappings; only `vera disconnect` drops them. This replaces the per-repository `post-checkout` hooks an older setup used to copy a checkout's files into each new worktree.
- **The hooks are switched per machine in Vera (client 1.5.0, LOR-944)**. Every sync (after the bundle and the connectors, before the status) asks `GET /api/machines/remote/settings` and reconciles the three hooks above with `{ hooks }`: a hook that is on is written as at the connection, one that is off has its file removed while it still is the copy this client wrote. A copy the person edited stays where it is and is reported `edited` (omp loads every file under `hooks/post/`, so an edited copy there cannot be switched off: the sync says so and the state stays `edited`). A person's edit is never overwritten. The last answer is kept in `state.json` (`machineSettings`); when the call fails (offline, a 5xx, a head that does not have the route, an answer that is not the shape) the hooks and the kept answer are left as they are, the sync says so and still succeeds. `vera install` honours the kept switches too. The status the client posts gains `hooks: [{ agent, hook, state }]`, the state of each hook for omp: `installed`, `edited`, `off`, `skipped` (on, left out on purpose: a file of that name that is not this client's, or the machine receives neither skills nor rules for the reflect hook). The Machines tab's details row lists the hooks with a switch each, saved at once, and each agent's state in an icon and words; until the machine has synced after a change it says «Waiting for the machine». `reconcileHooks` and `fetchMachineSettings` are exported from `vera.mjs`. **The hooks' settings are in Vera too (LOR-945)**: the settings answer carries `hookSettings`, and the client writes `~/.config/vera/hooks.json` (`{ "gmail": { "typedClosingServers": [...] } }`, which the hooks read as before; the hook code did not change) from it at every sync, as a `json` entry of the manifest that keeps the file's first content, so `disconnect` puts it back byte for byte or removes a file it made. A file that already holds the same mailboxes is left as it is. Where Vera has none yet (`hookSettings: null`) and the machine's file names mailboxes, the client offers them once with `POST /settings/adopt` (the first offer wins, a name that is not a Vera connector name is left out and said); a machine whose file differs from what Vera holds is overwritten at its next sync, and the sync output says what the file named and what it names now. A head that sends no `hookSettings` is not acted on. The Machines tab shows them under the table («Impostazioni degli hook»): the Gmail mailboxes as toggle chips of the person's own Google connectors, saved at once, and a stored name that is no longer one of them as «non più presente» with Remove (`machines/HookSettings.tsx`).
- **Omp only (client 1.7.0, LOR-1114)**. omp is the only coding agent Vera sets up on a machine (Claude Code, Codex and Gemini are no longer coding agents of Vera; the subscription proxy that lets omp spend a Claude or ChatGPT plan is unchanged). `vera connect`, `install` and `sync` write connectors, skills, rules, memory and hooks into omp's files only; the `auth-headers` command, the `claude mcp` calls, the Codex TOML tables, the links into other agents' `skills/` folders, the disabled `memory` stub and the Python and shell hooks are gone. A machine an earlier client set up gets what that client wrote in Claude Code's and Codex's files removed once, at the next `sync` (or `install`, whichever runs first): each manifest entry recorded for `claude` or `codex` is undone exactly as `disconnect` would undo it (a marked block, an inserted line or table, a JSON key or hook cut out of the text, a link, a hook file that is still the copy the client wrote, a directory it made once it is empty, a `claude mcp remove` for a server it added through the CLI, and the git exclude lines of project files it made), and the sync says so in one line. The cut is by the manifest's record, so a line, key, hook or skill the person has in those files stays, and a file the person changed since keeps their change; once the entries are gone a later sync finds nothing to do. Test: `vera.agents.test.mjs`.
- **Tests**: `packages/connect/vera.connectors.test.mjs` (user and folder scope for omp, the renames, a vanished connector, foreign entries left alone, the omp shadow stub, the git exclude, the 403 and offline cases), `packages/connect/vera.agents.test.mjs` (per agent against a temporary HOME holding the owner's own files: install then disconnect is byte-identical, install
  twice is a no-op, an omp setting the person has is never replaced, and the one-time removal of what an earlier client wrote for Claude Code and Codex leaves the person's own entries alone), `vera.connect.test.mjs` (the pairing, the printed code, the polling and its
  limits, `connect.sh` run for real with a fake `curl`) against an in-process fake relay, `packages/skills/library-bundle.test.mjs` (the bundle and the MCP server), and the
  relay specs in `routes/__tests__/machines.spec.js`.
  `vera.hooksettings.test.mjs` (hooks.json written from Vera's settings and put back by `disconnect`, adopted once, a differing file overwritten with a note, nothing adopted when settings exist), `vera.hookswitch.test.mjs` (the switches: off unwires and removes an unchanged file, an edited one stays and is reported, a failing `/settings` changes nothing, on again wires it back; `fakeRelay`'s `state.hooks` and `settingsAnswer`), `vera.browser.test.mjs` (the door against a fake head, `fakeBrowserHead` in `testkit.mjs`: list, stable ports and the token file, a JSON call and a 3 MB WebSocket echo through the door, the rewriting, refusals, the service installed once and removed) and `vera.hooks.test.mjs`
  (installed, wired, idempotent, removed on disconnect, a person's hook left alone, and what each hook does when `python3` and a Node with TypeScript support are there).

## The browser card: one live card per Chrome profile (2026-10-07, LOR-533; live card 2026-10-14, LOR-592 and LOR-593)

A browsing turn of the `chat` voice showed only tool text, so on 2026-10-07 the head drew the last page a call left as a read-only
card (commit `3012ca944`). On 2026-10-14 the owner chose layout A of two drawn options (`docs/design/DECISIONS.md`; brief
`docs/design/brief-browser-card.md`): **one card per Chrome profile per assistant message**, live while the message streams, holding the
actions, the tabs and the page as it looks now, and answering the browser's confirmations itself instead of a decision page. The browser
shim keeps one picture after each page-changing call of every browser mount and adds one `frame: <id>` line to that call's result
(`docs/servers/browser.md`, "A picture of each page the agent changed", which is also the privacy account). One commit (`08f0eae9d`) replaces the
per-call card with the live card, answers the question in it and tells the guard before the run resumes; the fixes an
independent review asked for (the composer notice, a navigation asked without a site, untitled tabs, idle renders, the
resume wiring test, the band's accessible names and focus) are part of it. A second commit (`247989cf4`) draws a call the
browser guard held as a failed step that moved the profile nowhere: the shim's refusal is stored as an ordinary
completed result, because the MCP `isError` flag does not survive into the head, so the card reads the shim's two
refusal openings (`Not run yet: the browser guard holds`, `Refused by the browser guard:`). A third (commit `824351701`)
makes the band register the call it answers with the approval context, as the thread's approval card does: the context
counts registered calls when it holds no pending action, which is the case in the first turn of a new conversation
(the chat view keys it by the route's conversation id), so a band that answered an unregistered call never submitted.
It also gave a no its own reason for the model ("The person answered no to this action in the chat..."): without one
the SDK hands the model the question's text, and the model reported the action as still waiting for a yes. Since 2026-10-28
(LOR-745, "A no tells the model it did not run") the server words every no, so the band sends none. A step that
did not simply run (failed, waiting, answered no) says so in words after its site, not by its mark alone. The SDK
stores a call it did not run as "Blocked: <reason>"; the card reads that as a step that did not run, and as the person's
no when the reason begins with the server's own wording, so a reload still says so.
A fourth (commit `538663d28`, branch `lor-599-tab-pictures`, LOR-599) makes the
card's tab chips a tab list that picks a tab: each tab shows its own newest picture and its own actions, and "Show all N
actions" opens the whole turn across every tab, each step naming its tab. The frame line may end ` page: <n>` (the shim
writes the page a call acted on, `docs/servers/browser.md`); a frame without it belongs to the tab of the call that took
it, and a message of the older shim keeps its one picture and one list. A step carries the tab it acted on (the call's
`pageId`, the tab a `select_page` switches to, the one a `new_page` opens), pictures are kept four per tab and forty in
all (the shim's store now keeps forty), and a picture of one tab is never drawn under another's chip while it loads. The
route is unchanged. Tests: `browserSessions.test.ts` (per-tab frames and steps, the default tab, the derived tabs) and
`BrowserSessionCard.test.tsx` (selection, keyboard, history, Italian, an older shim's message).

- **The route.** `GET /api/browser-frames/:id` (`routes/browserFrames.js`, `services/browserFrames.js`), behind
  `requireJwtAuth`, mounted in `api/server/index.js` and `routes/index.js`. The id is checked against `^[0-9a-f]{32}$` before a
  path is built from it. The one file read is `<BROWSER_FRAME_DIR or /tmp/assistant-browser-frames>/<id>.jpg|png`, opened with
  `O_NOFOLLOW` and refused unless: the directory is a real directory this process owns and no one else can open (0700), the
  file is a regular file this process owns with no group or other bits, between 1 byte and 2 MiB, no older than 15 minutes
  (an older one is unlinked on the way out), a JPEG or a PNG **by its first bytes**, and named with the extension its bytes
  have. Everything else, whatever the reason, is the same bare `404 {"code":"FRAME_NOT_FOUND"}`, so the route says nothing about
  which frames exist. The answer is `no-store`, `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`,
  `Cross-Origin-Resource-Policy: same-origin`, and carries `X-Frame-Expires-At` (the file's modification time plus 15 minutes),
  which is how the card states the real lifetime. Only `GET` is registered, and a spec fails if another verb is.
- **Who can fetch it.** Any signed-in session of the head that has the id. The id is 128 random bits and appears only in the
  result of the call it belongs to, so it is as reachable as that conversation; this head serves one person, and a head with
  several unrelated people would need a frame bound to a conversation, which this does not do.
- **The model.** `ToolResultCards/browserSessions.ts`: `browserSessions(content, {isSubmitting, pendingRequests})` returns one session per
  browser mount in the message, in the order each was first used. A browser mount is an MCP server named `browser` or starting
  with `browser-` (`browser`, `browser-acme`, `browser-studio`; `browserless` is not one), read from the
  call's `mcpServerName` or the `_mcp_<server>` suffix of its tool name. Per session: the **steps** (every call, reads included: the tool, a verb
  id, a status `done|running|failed|waiting|answered-no`, and the host it acted on, which is where a navigation was sent, else the
  tab the call's own result selects or the `pageId` it names, else the page the profile was last known to be on (a navigation to an address that yields no http(s) host names no site, and the site
  the profile is on is then unknown until a result lists the tabs); never a path, a query,
  credentials or a typed value), the **tabs** of the newest `## Pages` list a result of the server holds (last `## Pages` line of the
  result, as the shim reads it; `<n>: <title> (<url>) [selected]`, `<n>: <url>`, `<n>: about:blank`; a title is cut at 80
  characters, and a title that is only the address, the address without its scheme, a full address, or the host followed by a path, query or
  fragment is no title, because Chrome names an untitled page by its address and the chip shows the host), the **frames** (`frame: <32 hex>` as the last line of a call that succeeded, newest first, eight at most), the
  **asks** and `running`. A result is parsed once per call object (a `WeakMap`), so a streamed delta does not re-read old results.
  The state pill is `waiting` while an ask is open, else `working` while a call runs or the message is the one streaming, else
  `finished`. Nothing is stored: the card is recomputed from `message.content` on every render, so it is live with no new SSE event.
- **Anchoring.** `ContentParts` wraps the message in `BrowserSessionsProvider` (`ToolResultCards/BrowserSessions.tsx`), which publishes the
  sessions in a context; a session's anchor is the id of its first call. `ActivityPhaseGroup` (given `browserAnchorIds` for its
  segment), `ToolCallGroup` (the ids of its parts) and a lone `ToolCall` (its own id) render `BrowserSessionCards` for the sessions
  anchored in a call they hold, and **only when they hold a browser call** (`browserCallIds`; a lone `ToolCall` checks its tool name), so a
  message with no browser call never reads the context per streamed delta and the provider keeps one value while a message has no
  browser session, outside their fold and only when no group or phase above has already done it (the
  `ToolResultCardsHoistedContext` the Linear, calendar and Stripe cards use), so a profile has exactly one card per message
  wherever its calls are grouped or phased, the card sits where the profile was first used, and it follows its anchor call when
  that call joins a group. A card is wrapped in `CardErrorBoundary`. A message that is not the latest never reads as streaming.
- **The card.** `ToolResultCards/BrowserSessionCard.tsx`, layout A of `docs/design/brief-browser-card.md`: the header (globe mark, the
  server's `title` from `useMCPServerTitles`, which reads the `title` the client's own `/api/mcp/servers` list already carries
  and falls back to the server name; "N actions · M tabs open"; the pill), the question band, one row of tab chips (title, else host, else
  "Blank tab"; the selected one with `border-border-xheavy`), the picture with "host · temporary copy until 14:47" (the time from
  the route's `X-Frame-Expires-At`), the last three steps and "Show all N actions". Named tokens only, no raw hex or px, the running
  mark does not spin under `prefers-reduced-motion`.
- **The picture.** `useBrowserFrame(candidates)` tries the session's frames newest first and takes the first that loads (session
  fetch `request.getResponse`, `arraybuffer`, `image/jpeg` or `image/png` only, not past its expiry): a 404, a network error, a wrong
  type, an expired copy or a picture that does not decode (`onError`) gives way to the frame before it. While a newer picture loads
  the one on screen stays, and its object URL is revoked when it is replaced or the card goes. With none that loads there is no picture
  and no placeholder (a withheld frame is the guard working); the steps and tabs still show. Fetched pictures are kept by id (24)
  so that a card that remounts when its anchor call joins a group does not blank and refetch.
- **Answering in the card.** A pending `tool_approval` action is read from `pendingApprovalActionFamily` (the one `ChatView` and the
  composer already use). The band of a call shows when the action has a request for it: the lead is composed from the tool and the host
  (`com_ui_browser_ask_<tool>`, the host of a navigation's target or of the selected tab, "this site" when unknown), the request's
  `description` (the guard's reason) is shown as written, and the buttons are the tool's own yes (`com_ui_browser_yes_<tool>`, the
  wording of `packages/core/chat-strings.mjs` `confirmActions`) and "No, leave it", on `variant="submit"` and an outlined
  `text-text-destructive`. A click records one decision for that `tool_call_id` in the `ApprovalContext` (`setDecision`) and, when
  `isReady(actionId)` (every request of the action decided), calls the same `submitToolApproval` the review panel uses, so the answer
  that completes the batch sends one submit with every decision. An answer can be changed until the batch is sent; while it is
  sending both buttons are disabled; a 409 or an error shows the head's own "expired" or "could not send" line.
- **All-browser or mixed.** `isAllBrowserAction(payload)`: every `action_request` is a call of a browser mount (`browser` or `browser-*`,
  from the tool name) and its `review_configs` entry allows both `approve` and `reject`. When it holds, the bands carry the buttons and
  each mounted card **claims** the calls of its bands in `browserBandIdsFamily` (a layout effect, so the default UI is not drawn for a
  frame), released when the card unmounts. The default UI then stands down for exactly the claimed calls: `ThreadToolApproval`
  (`Part.tsx`) draws nothing for a claimed call, and the composer's `PendingToolApprovalPanel`, its button and the overlay room it
  reserves draw nothing when **every** request of the action is claimed (`isActionOwnedByCards`). When the action also holds another
  tool, or a config withholds the yes or the no, nothing is claimed: the default UI keeps everything and the band shows the question, the
  reason and one line pointing to the panel instead of buttons. A call no mounted card holds (a card that threw, a call inside a
  subagent) keeps the default UI too, so an action is never left with nobody able to answer it. While the card holds the action the
  composer is not empty: `PendingToolApprovalButton` draws one button, "Waiting for your yes in the browser" (`status-warning` tokens), in the
  toolbar slot of the review button; it scrolls the first band it finds (`[data-browser-band=<tool_call_id>]`) to the middle with
  `behavior: 'instant'` (never smooth) and focuses its first usable button, and never moves anything by itself, because the card sits at
  the profile's first call, far above the composer in a long turn. The default UI shows the arguments and
  the band does not (the guard's reason is what it shows), which is the choice of the brief. The question names the site the call goes to: a
  navigation with no http(s) host in its address, a reload, back and forward are asked "May I open a page?", never with the page the profile
  is on. Each band is a `role="group"` named by its own lead (`aria-labelledby`, the buttons `aria-describedby` it); when the answered
  bands go away focus moves to the card's state pill (`tabIndex=-1`) if it was lost or inside the card.
- **Declined shows as declined for the session.** The decline a person gave is kept in `browserAnswersFamily` (memory only) and laid over
  the step once the call settles ("You said no"); the SDK's rejection text is the guard's own reason, so it cannot be told from a failure
  by the result, and after a reload a declined call reads as failed.
- **Resume notify.** `api/server/services/browserGateNotify.js`, called from `controllers/agents/resume.js` right after
  `recordApprovalDecisions` and before the run resumes: for every request of a browser mount that has a decision it posts
  `{toolUseId, decision, conversationId, userId}` to `${BROWSER_GATE_URL ?? http://127.0.0.1:8321/browser-gate}/chat-decision` with the
  shared key `BROWSER_GATE_KEY` in `x-browser-gate-key` (approve for approve; reject, edit and respond are a no). The whole batch is bounded at
  two seconds, a failure is logged at warn level and never blocks the resume, and with no key nothing is sent and an error is logged
  (once per resume): the guard refuses the call, which fails closed. The guard binds the approval to that one call; it is not a standing
  permission for the profile (`docs/servers/browser.md`, "Confirming a browser action in the chat").
- **Strings.** 79 keys in `en` and `it`, identical sets: `com_ui_browser_card_*` (header, pill, tabs, picture, steps control, band),
  `com_ui_browser_step_*` (a sentence per chrome-devtools-mcp tool the mounts expose, with `Used {{0}}` for any other),
  `com_ui_browser_ask_*` and `com_ui_browser_yes_*` (the eleven gated tools and a default). The 22 `com_ui_browser_frame_*` keys of the
  2026-10-07 card are gone. Counts use the `_one` and `_other` families. Hosts and page titles are data and are not translated.
- **Tests** (fork): the route's two specs are unchanged. New: `ToolResultCards/__tests__/browserSessions.test.ts` (servers and
  anchors, statuses, hosts and the site carried forward, a verb for every tool, tabs, frames, pending asks, answers, the all-browser
  rule), `BrowserSessionCard.test.tsx` (header and pill, titles, tabs, the picture and every fallback, object URLs, steps and "show all",
  every question and yes in both languages, the neutral lead, the band names, the focus move, the right decision for the right `tool_call_id`, a batch over two profiles, the mixed
  fallback, the claim and its release), `__tests__/ContentParts.browserCard.test.tsx` (one card per profile across groups and
  phases, two profiles two cards, a live append, the anchor moving into a group, and no card request from a part that holds no browser call), `ToolApproval.test.tsx` (`ThreadToolApproval`),
  `approval/__tests__/Review.test.tsx` (the panel and its button stand down, the composer notice and what it does), the
  `browser guard notice` block of `controllers/agents/__tests__/resume.spec.js` (the notice runs after the claim with the claimed action and
  the decisions, holds the ACK and the run's rebuild until it settles, does not block when it fails, and is not called for a refused batch
  or a lost claim), and `services/__tests__/browserGateNotify.spec.js`
  (fetch mocked: only browser calls, the mapping, the URL and key header, the two-second bound, no key, a refusal, an HTTP error, a
  body that is not JSON, malformed input; it never throws).
- **A merge of upstream must keep** the mount lines in `api/server/index.js` and `routes/index.js`, the `BrowserSessionsProvider` in `ContentParts`,
  the `BrowserSessionCards` lines in `ActivityPhaseGroup` and `ToolCallGroup`, and in `AppToolResultCards` (`Providers/hostSlots.tsx`) for a single call (and `browserAnchorIds` in `ContentParts`),
  `ThreadToolApproval` in `Part.tsx`, `usePendingToolApproval` and `PendingBrowserApprovalNotice` in `packages/chat/src/components/approval/Review.tsx`, `browserCallIds` in `ContentParts` and `ToolCallGroup`, and the `notifyBrowserDecisions` call after
  `recordApprovalDecisions` in `resume.js`: a dropped one shows as a card that never draws, a second card, a default review panel
  that still shows beside the card, or a guard that never hears the answer, with nothing failing.
- **Not exercised**: the card was never rendered in a browser or on a phone (no `uishot`, no axe run), never against the live head with
  a real account, a real model turn or a client-shaped stack; the resume notify was tested with `fetch` mocked, not against the real
  escalation service. The first render of the card is the integrator's check.
- **Proved on a throwaway stack, for the 2026-10-07 card** (the route and the shim line are what this proved; the live card of 2026-10-14 has unit tests only, see below) (own Mongo, compose project `lor533proof`, the base image built from the patch commit, the
  model played by aimock, `api` on host networking at loopback port 3095 so it reaches a real headless Chrome 154 on the box,
  the real browser shim from the assistant branch in front of the real `chrome-devtools-mcp` 1.9.0, a stand-in for the
  escalation service and the broker on loopback, a local page of a restaurant, one login through the real form): a turn with
  `navigate_page` and `press_key` stored `frame: <id>` as the last line of both tool outputs; the files were 0600 in a 0700
  `/tmp/assistant-browser-frames` owned by `node`; the route answered 200 `image/jpeg` with `no-store` and the expiry header,
  401 without a session, and 404 for a traversal, an upper-case and a short id. A page that said "Just a moment... Verify you
  are human" (a result the result-text detector does not flag) and a turn with the control service saying a handoff was open
  each produced no frame line, no file and no card; a frame file deleted under a stored message gave a 404 and no card, with the
  "Ran 2 actions" row intact. Rendered at 390x844 and 1440x900, light and dark, English and Italian (8 captures): axe
  (wcag2a, 2aa, 21a, 21aa, 22aa, best-practice) reports 0 violations on the card in all eight, and on the whole page one that is
  not the card's, `aria-hidden-focus` on the sidebar at desktop width; no horizontal overflow; no raw hex in the card;
  `uislop`: 0 of 14 patterns. A frame adds about 100 to 230 ms to a `navigate_page` (medians 204 and 212 ms without the flag, 344 and 444 ms with, two runs). Sheets in
  `~/.cache/renders/lor533/final/` and the scripts in `~/.cache/renders/lor533/proof-scripts/` (not committed). **Not exercised**:
  the page through the live head with a real account, a phone, a real model turn, a client-shaped stack (it has no such mount).

## The browser panel: every profile, live, beside the chat (2026-10-19, LOR-601 to LOR-605)

Three commits on branch `feat/browser-panel` (plain Conventional Commits: the `Product-patch:` trailer and the ceiling are going away,
LOR-622; the patch count line is the integrator's). Tenant-only files, behind `features.browserPanel` (`docs/servers/browser.md`, "The
browser panel"). The host side is `assistant-browser-live.service`; this section is the head's.

When `TENANT_BROWSER_PANEL=true` the head replaces the per-profile `BrowserSessionCard` with a fixed right-hand browser panel. It is a 400 px
column beside the artifacts slot on a desktop (the artifacts slot is untouched) and a bottom sheet under 768 px, opened by a "Browser" pill in
the chat header that carries a live dot and the number of open tabs. The panel is fed by one authenticated Server-Sent Events stream that
`api/server/routes/tenantBrowser.js` proxies from the host's live service (`TENANT_BROWSER_LIVE_URL`, with `BROWSER_GATE_KEY` as
`x-browser-gate-key`), so the page never talks to the service and never holds its key. The route also proxies a tab's picture (JPEG only,
`no-store`) and starts "take control" through dispatch's `head_request_handoff` (`TenantDispatchClient.requestHandoff`: a refusal of the
handoff service answers 409 with its reason, an unreachable dispatch 502). All three routes are behind `requireJwtAuth` and answer 404
unless the flag is on, read per request. `/api/config` carries `browserPanelEnabled`. The stream is opened only while the panel is open and the page
visible (`pictures=1` with it), so a closed panel or a hidden page connects nothing and the host reads no browser for nobody; the header
button therefore has no live count while the panel is closed. A tab the service withholds or denies (the closed list, `docs/servers/browser.md`)
is drawn as its site under the panel's own words ("Pagina riservata"), with its steps likewise, and a profile whose pictures the tenant
switched off says so. The open state is kept in localStorage like the left nav
(`browserPanelExpanded`, `store/settings.ts`). Chips, labels and order come only from the stream's payload, so a tenant with one or
six profiles needs no change here.

In the chat each profile becomes one line per message ("Browser · Personale, 4 passi · mostra", `BrowserSessionLine.tsx`) that opens the
panel on that profile and on the front tab with the host of the session's last page (the session data keeps a host, not a path), else any
tab with that host, else the front tab. A gated click's Yes/No stays in the chat as an approval card and is also drawn in the panel on the
profile that asked; both render the same `QuestionBand` (now exported from `BrowserSessionCard.tsx`), so one answer resolves both. The
panel does not claim the default review UI: only the chat line and the old card hide it, because the band-ownership list cannot count two
owners. With the flag off there is no button, no stream and the old card renders unchanged (the existing card specs are untouched).

**The screen inside the panel (LOR-674).** "Take control" no longer opens a link: `api/server/routes/tenantScreen.js` serves the profile's live
screen over the person's own session. `POST /api/tenant/screen/:profile/ticket` (behind `requireJwtAuth` and `requireIdentity('escalation')`, 404
unless the flag is on) asks the escalation service's `/head/screen/status` and, when the caller's own handoff is open on that profile, mints a
ticket (`services/tenantScreenTickets.js`: 32 random bytes in memory, 20 s, single use, bound to the person and the profile, at most 256). The
page then opens `GET /api/tenant/screen/:profile/ws?ticket=…`, a WebSocket (`ws`; the `upgrade` listener is attached in `server/index.js` and
ignores every other path) that requires an `Origin` equal to the request's `Host`, consumes the ticket, dials the service's `/head/screen/<profile>`
with `x-browser-gate-key` and the person's freshly signed identity (`TenantEscalationClient.openScreenSocket`; `BROWSER_GATE_URL` origin) and
bridges binary frames both ways, closing `4001` when the handoff ended and `4002` when the service refused. `POST /api/tenant/screen/:profile/done`
is "Done". The retired `POST /api/tenant/browser/handoff/end` and the `link` of `POST /api/tenant/browser/handoff` are gone (it answers
`{ granted, deadline }`). The client is `BrowserPanel/ScreenView.tsx` over `@novnc/novnc` (MPL-2.0, a file-level copyleft that its AGPL/MIT
neighbours may be combined with: the licence allows AGPL-3.0 as a Secondary License). The proxy and the tunnel must pass WebSocket upgrades on
`/api/tenant/screen/*/ws` and keep `Host`. Proved by `__tests__/tenantScreen.spec.js` (real `ws` against a fake escalation service).

**Proved how.** `api/server/routes/__tests__/tenantBrowser.spec.js` (36 tests, a fake upstream) and `config.spec.js`; in the client
`BrowserPanel/__tests__`, `useBrowserLive.spec.tsx`, `BrowserSessionLine.test.tsx` and `Presentation.browserPanel.test.tsx`, beside the
existing card, `ContentParts` and `Presentation` specs. **Not exercised**: the real `sse.js` against the live service, a real approval
answered end to end, the column inside the real app layout, a phone, a real model turn.

## Answering a run from the head, and a live run list (2026-10-15, LOR-596, LOR-598)

One commit on branch `lor-598-answer-from-head` . Tenant-only files; no upstream file is touched beyond the one inbox hook below.

- **The list is reactive (LOR-596).** The run panel's anchor read the messages cache with a one-off `getQueryData` inside
  a memo that did not depend on the cache, so a start line that rendered before the cache held it latched `null`, and the
  10 s run list returning the same array never recomputed it: the panel stayed hidden until a reload. `useTenantRunAnchorId`
  now subscribes to the cache (`useSyncExternalStore`, snapshot is the earliest run-bearing message id, a primitive).
  `useTenantRunsIndex` polls every 3 s while any run is going or waiting and every 10 s otherwise, and is invalidated by
  every inbox event and by a finished `dispatch` tool call in any conversation (`useTenantRunsSync`, mounted in
  `useTenantInbox`). The server side was checked on the live stack (2026-10-15): the run `task-3e2e6d21` was in the run
  records from 15:46:19, its start line was saved a second later by `[tenant/inbox]` into the conversation its record
  names, `sender` equal to the run identifier, and `[tenant/runs]` logged no error, so the miss was the client's join, not
  the sender or the index. The exact render ordering was not reproduced in a browser; the regression test fills the cache
  after the first render, which the old memo could not follow.
- **`client/src/hooks/useTenantRuns.ts`** is the tray's data layer and draws nothing: `useTenantRuns()` (live, waiting
  and recent runs with status, `waitingOn` `{ question, options, kind, questionId, gate }`, report, conversation id and
  times) and `useTenantRunActions()` (`answer`, `resolveGate`, `openGateLink`, each rejecting with a
  `TenantRunActionError` whose `code` the tray maps to a locale key; an idempotency key is kept per tap until it
  succeeds). The in-message panel keeps working until the tray replaces it.
- **Routes (`api/server/routes/tenantRuns.js`).** `POST /api/tenant/runs/:id/answer` (an option by position or free
  text, `questionId`, idempotency key), `POST .../gate/:gateId` (an option by position) and `POST .../gate/:gateId/link`,
  all behind `requireJwtAuth`; since LOR-673 none is behind a switch (`TENANT_ANSWER_FROM_HEAD` is gone). `GET /api/tenant/runs` marks
  `waitingOn.gate.headResolvable`. Since LOR-710 and LOR-711, three reads of a conversation's agents and a run's
  transcript (no client UI yet): `GET /api/tenant/runs?conversationId=`, `GET /api/tenant/runs/counts` and
  `GET /api/tenant/runs/:id/events?cursor=&limit=`, through `head_list_runs`, `head_run_counts` and `head_run_events`
  (`docs/servers/dispatch.md`, "A conversation's agents"); specs in `tenantRuns.spec.js` and `tenantMultiUserRoutes.spec.js`.
  The transcript view of one agent (LOR-716) is `client/src/components/Chat/Agents/RunTranscript.tsx` (`{ runId, run }`): it pages `/events`
  forward, follows the run's SSE stream for the live tail, and folds the rows by the rules in `transcriptModel.ts` (`DECISIONS.md`, LOR-716).
- **Two clients.** `TenantDispatchClient.js` now speaks to dispatch's `/head` surface (`DISPATCH_HEAD_URL`, default
  `http://127.0.0.1:8319/head`; it replaces the unset `DISPATCH_MCP_URL`) with `head_list_runs`, `head_run_output` and
  `head_answer_run`, which the model's `/mcp` does not list. `TenantEscalationClient.js` calls the escalation service's
  `/head/gate` and `/head/gate/link` with `BROWSER_GATE_KEY` (`x-browser-gate-key`), at the origin of `BROWSER_GATE_URL`.
- **Authorization is the signed-in session alone.** A run has no owner and dispatch is box-wide, so on a deployment
  where several people can sign in (google-sso auto-provisions) any of them could answer any run. Fine for the one-person
  deployment this runs on; revisit before it is not.
- Tests: `api/server/routes/__tests__/tenantRuns.spec.js` (auth, validation, idempotency, status mapping, the switch) and
  `client/src/hooks/__tests__/useTenantRuns.spec.tsx` (the anchor heals when the cache fills late, grouping, the sync, the
  actions). `docs/servers/dispatch.md`, "Answering a worker from the head", has the whole account.

## The question cards: a push opens the app, a password in one step (2026-10-20, LOR-672, LOR-673)

- **Routes (`api/server/routes/tenantAsks.js`, `TenantEscalationClient.js`).** `GET /api/tenant/asks` lists the signed-in
  person's open questions; `POST /api/tenant/asks/:gateId/secret` (`{ value }`), `.../cancel` and `.../answer`
  (`{ optionIndex | text, idempotencyKey }`) answer one. All behind `requireJwtAuth` (a bearer token a page on another site
  cannot send) and `requireIdentity('escalation')`, and each calls the escalation service's `/head/asks`, `/head/ask/*` with
  `BROWSER_GATE_KEY` and the signed identity. No handler logs a body: a password rides in the body of the `secret` route
  and `tenantAsks.spec.js` pins that it is in no log line and no response. `/api/config` carries `escalationEnabled`
  (`TENANT_ESCALATION_ENABLED`, `features.escalation`); without it the client never polls.
- **Client (`components/Chat/Asks`, `hooks/useTenantAsks.ts`).** `AskStack` draws the cards of one surface (`scope`: a
  profile, `'unscoped'`, `'passwords'`, `'all'`), `SecretAsk` the password card (the value lives in the input's DOM node,
  never in state), `GateAsk` a gate's. The chat's browser card shows the password cards while its browser works; the
  browser and tasks panels mount `AskStack` too (`?browser=<profile>&ask=<gate>`, `?ask=<gate>`).
- **The service worker (`sw/tenant-push.js`)** opens or focuses a window of its own scope on the push's `path` and refuses
  any other target (`tenantPushWorker.spec.ts`). Design: `docs/design/brief-question-cards.md`. With the app already open
  (LOR-749) the tap does not trust one step of getting there: it raises the window without letting that gate the rest, asks
  the page to open the path itself (`LC_OPEN_PATH`, answered `LC_OPEN_PATH_ACK`; `hooks/useNotificationOpen.ts`, mounted in
  `Root.tsx`: the router when the page is already on that chat, so `RightPanelHost` reads `?browser=&control=1` with no
  reload, a load of the address otherwise), navigates a page that did not answer within two seconds, and opens the address in
  a window when the navigation is refused or does not finish in three. The 2026-10-27 report (the tap raised the app on an
  empty new chat) is a window raised and not navigated; which step the phone refused was not observed, so each step is
  covered by the next one.

## Answering once: a repeated approval is not "already handled" (2026-10-15, LOR-595)

The resume route consumes a paused action with a one-way CAS, so a second submit of the same decision found the action spent and was
answered 409, which the client draws as `com_ui_approval_expired` ("This request expired or was already handled.") although the
person's own answer had just been applied. One commit (branch `lor-595-answer-once`)
adds `api/server/services/resumeReplay.js`: per paused action (user, stream, generation, action id) a digest of the decision applied
(the decisions, or the answer of a question), in memory, ten minutes, 500 entries. `resume.js` records it when the claim is won and
acknowledges a repeat of exactly that decision with 200 `{ status: "resuming", repeated: true }` on the three paths that used to
409 it (the job no longer requires action, the action id is no longer pending, the claim lost the race); it forgets the entry when a
stale schedule aborts the run after the claim. A different decision, another action and an action nobody answered still get the
409. A restart forgets the record, which only brings the 409 back for a repeat that crosses it. The client is unchanged: it draws a retry as answered only when the server says so with a 200, and every 409 still says expired (a heuristic that
drew a 409 after its own unanswered attempt as answered was dropped, since the 409 can also mean the action expired or the opposite answer was applied elsewhere). Tests: `resumeReplay.spec.js`, the `answering once` block of `resume.spec.js`
and two cases of `ApprovalContext.test.tsx`. The escalation service's side (an answered ask is not asked again, two tool-use ids
for one action share one question) is in `docs/servers/browser.md`. Not exercised: a real resume against the live head.

## A no tells the model it did not run (2026-10-28, LOR-745)

Symptom, read live in the Italian head: the person tapped Rifiuta on the card of a gated write (a mail, `retain` on the group
memory), the approval log said "Rifiutato", nothing ran, and the conversation's last answer still said the action was waiting on
the card ("La mail non è partita: la card di approvazione è in attesa della tua risposta", "Il salvataggio non è ancora
avvenuto ... è ferma sulla scheda di approvazione"). The run did pause before the model could answer, and the decision did
resume it: the model's answer came after the no. What it read was the card's own question text. The SDK stores a declined call
as the tool result "Blocked: <reason>" and, when the decision carries no reason, uses the policy's `reason`: for a tenant's
`writeTools` that is `WRITE_TOOLS_REASON` (`packages/core/render-librechat.mjs`: "... It has not happened yet: approve to let it
through, edit the arguments first ... or reject to stop it."). The thread card sent `reason: undefined` for a no with nothing
typed, so the model was handed a sentence that says the call can still be approved. The browser band had already hit this on
2026-10-15 and worded its own no on the client (see "The browser card"), which is why a browser click was acknowledged and a
mail was not; nothing else had the same fix.

- **The fix is where the decision is adapted for the run, not in each card.** `mapToolApprovalResolutions`
  (`packages/api/src/agents/hitl/resume.ts`, the one adapter the resume route uses) gives every `reject` a reason of its own,
  `approvalDeclinedReason(resolution.reason)` from `packages/data-provider/src/approvalDecline.ts`: "The person answered no to this
  action in the chat. It did not run. Do not retry it or reach the same result another way; tell them you left it and ask what they
  want instead." A note the person typed in the card is kept, after the outcome and quoted, and the text then lets the model act
  on it instead of retrying the same call. A reason that already starts with the outcome (a tab opened before this) is not wrapped
  twice. So the thread card, the browser band, the panel's card and any other client get the same words, and a policy's `reason`
  can never be what the model reads after a no. An approval needs nothing: the model reads the real result, with LOR-657's
  "[Approved in chat]" note on an MCP call.
- **The words are shared with the client** (`librechat-data-provider`, like `hasConfiguredFooter`): the browser card reads a stored
  result back, after a reload, as "the person said no" when it begins with `Blocked: ` plus `APPROVAL_DECLINED_PREFIX`, and the
  two disagreeing would turn a no into a failed step. The band no longer sends a reason of its own (its `DECLINED_FOR_MODEL` is
  gone), so a plain no from it no longer writes that English sentence into the approval ledger as the person's reason; a note
  typed in a thread card still does.
- **Not changed:** what is gated, who may decide, the allowed decisions, the ledger, the receipts, `respond` (the person's text is
  the result the model reads) and the fail-closed rejection of an unrecognized decision.
- **Tests (fork, new).** `api/server/controllers/agents/__tests__/hitlDecisionOutcome.e2e.spec.js` drives a real run with the
  tenant's policy (`ask` plus the `reason` above) over the real resume route and checks, with a model that records what it is
  sent: a gated write pauses with one model call and no answer to give; a reject resumes with nothing sent and the model's tool
  result says the person said no and it did not run, never "has not happened yet" (before the fix the result was the card text
  verbatim); a reject with a typed note keeps the note; an approve resumes, sends once and the model reads the real result.
  `hitl/resume.spec.ts`, `approvalDecline.spec.ts`, the reload case of `browserSessions.test.ts` and the band's no in
  `BrowserSessionCard.test.tsx`. Not exercised: what a live model writes after the new result (the model, in Italian), on the
  live head.

## The head opens in the tenant's language (2026-10-06, LOR-565)

The client picked its language from the `lang` cookie, then the stored setting, then the browser's.
A tenant whose people all read Italian got an English head for anyone whose browser said English.
The change (commit `724075451`) lets the deployment say a default that sits between the person's own choice and the
browser.

- **Server.** `packages/api/src/html/locale.ts` (`injectTenantLocaleBootstrap`) puts
  `defaultLocale` into `window.__LIBRECHAT_CONFIG__`, ahead of the app, from `TENANT_DEFAULT_LOCALE`
  (rendered from `tenant.locale.default` as the head's own resource code, `docs/tenants.md`), through
  the same bootstrap helper the footer answer uses. Nothing is injected when the variable is empty.
  `api/server/index.js` takes the shell's `lang` attribute in the same order.
- **Client.** `client/src/locales/tenantDefault.ts` reads it; `detectInitialLanguage` in
  `i18n.ts` and the `lang` atom in `store/language.ts` put it after the cookie and the stored choice
  and before `navigator.language`. A person who picked a language keeps it.
- **`supported` is not read by the head.** The default wins over any browser language, so a browser
  language outside `supported` gets the default too; `supported` is the tenant's claim of what its
  text is fit for and is checked at render time against the locales the head ships
  (`packages/core/client-locales.mjs`, compared with the fork's `i18n.ts` by a test whenever the
  fork's files are on disk).
- **Tests** (fork): `packages/api/src/html/locale.spec.ts` (injection, absent without a value, not
  stacked, inert against a closing script tag, CSP nonce) and `client/src/locales/tenantDefault.spec.ts`
  (default over browser, cookie and stored choice over default, blank ignored; detector and atom).
- **A merge of upstream must keep** the three edits (`api/server/index.js`, `i18n.ts`, `store/language.ts`): a
  dropped one shows as the browser's language winning again for one of the two paths.

## Fork server errors: which a person can read (2026-10-07, LOR-570)

The question: the fork's own routes answer English error strings over HTTP, and a head whose people read
Italian must not show them. I read the client for every caller, then ran it on a throwaway stack (the
deterministic eval stack, base image at `6204fb60d`, own Mongo, port 3093) with the head in Italian (`lang=it`)
and drove the real failures in a browser. **Result: no person reads any of these strings, so there is no code to
return and no key to add, and this issue shipped no fork patch.**

| Route and string | Who reads it | Why it stays English |
| --- | --- | --- |
| `POST /api/agents/chat/resume` (`resume.ts`, `resume.js`): `Every paused tool call must be decided`, `Invalid tool approval decisions`, `Decision not permitted for one or more tools`, `This decision targets a stale action`, the ask-user answers, the schedule refusals | The browser's approval and ask-user cards, which read **only the HTTP status**: 409 is `com_ui_approval_expired`, anything else is `com_ui_approval_error` (`com_ui_ask_answer_error` on the batched question card) (`ApprovalContext.tsx`, `isExpiredError`). The resume controller's own errors carry an `error` field and no `message`; the shared chat middleware does set a `message` on some refusals, and `postGenerationRequest` puts it in the thrown `Error.message`, but nothing reads `error.message` or `response.data`, only `response.status`. | Observed: a real 400 (`Every paused tool call must be decided`, decisions emptied in the request) showed "Si è verificato un errore durante l'invio della decisione. Riprova."; a real 409 (`This decision targets a stale action`) showed "Questa richiesta è scaduta o è già stata gestita." Neither server string was in the page. |
| `GET /api/tenant/runs/:id/stream`, SSE `error` event `lost contact with dispatch` | The task log's stream hook sends the `error` event to its reconnect handler, which looks at the response code only and drops the message. | Observed (2026-10-14, when the log was a card under the message): with the event on the wire, the log shows the status chip "Riconnessione in corso" and the lines it had, and the text is not in the page. |
| `GET /api/tenant/runs` and `/stream`: `dispatch is unreachable`, `malformed run identifier`, `no such run` | The index query fails silently (no pill, no reference); the stream maps 400 and 404 to the chip `unknown`, anything else to `reconnecting`. | Observed on the stack, where there is no dispatch: the real 502 left the page without any trace of it. |
| `POST /api/tenant/inbox`: `tenant inbox is not configured`, `unauthorized`, `text is required`, `no conversation to post into`, `message not saved`, `internal error` | `librechat-say.mjs` on the host and the two CLI reporters (`packages/cli/lib/report-eval.mjs`, `report-usage.mjs`), all with a bearer token and never a browser; each throws it into a log line or onto the operator's terminal (`inbox refused the message (<status>): ...`). | The reader is the operator, not a person in the head. |
| `GET /api/tenant/push/key`, `POST /api/tenant/push/subscribe`, `POST /api/tenant/presence` (and `DELETE /api/tenant/push/subscribe`, which nothing in the head calls): `push is not configured`, `endpoint and keys.p256dh/keys.auth are required`, `deviceId and active are required`, `internal error` | `useTenantInbox.ts`: the key answer is read as `ok` or not, the subscribe answer is not read, the presence call is `.catch(() => undefined)`. | No toast, no text: the client never shows the body. |

The guard is the shape, not a test: a route that later puts a server string in front of a person (a toast, a
card) returns a code and the client maps it to a key in `en` and `it` (`docs/i18n.md`, the parity check holds
the two sets together), the way `useSteering` already maps `response.data.code`. Not exercised: a client-shaped stack
(the client code does not depend on the tenant), and a real dispatch (none exists on the throwaway stack, so the
SSE `error` event was served to the browser in its exact wire format, `event: error` and the JSON of
`tenantRuns.js:141`, rather than raised by a real dispatch failure).

Evidence: `~/.cache/renders/lor570/` (`resume-400-it.webp`, `resume-409-it.webp`,
`run-card-stream-error-it.webp`, not committed).

## Welcome, footer and voices in the reader's language (2026-10-07, LOR-571)

A tenant that gives its welcome, footer and voices in two languages still showed all of them in its default one:
the head serves one string for each (`interface.customWelcome`, `CUSTOM_FOOTER`, a model spec's label and
description, an agent's name and description) and nothing server side knows who is asking. The change (commit
`06b32314b`) lets the
deployment hand every language over and the client show each person their own.

- **Server.** `packages/api/src/tenant/texts.ts` parses `TENANT_TEXTS` (rendered by `render-env.mjs` from the
  tenant's translated fields, `docs/tenants.md`): JSON of the default language's code and, per translated field,
  `language code -> text` (`welcome`, `footer`, `voices.<id>.label` and `.description`, a voice keyed by its id,
  which is the model spec's `name`). A zod schema accepts only language codes as keys and strings as texts, the
  size is capped at 64 KiB (the renderer refuses the same bound, since Linux refuses a 128 KiB environment string),
  the variable is read once at boot so a malformed one is logged at startup, and anything unset, empty, malformed or empty of texts is ignored with a log line, so the head
  then behaves as it always did. `routes/config.js` puts the result in the authenticated `/api/config` as
  `tenantTexts` (never in the unauthenticated answer, which carries no custom footer), and `buildSharedLinkStartupPayload`
  puts the footer map alone into a shared link's startup config, since that page shows a footer and nothing else.
- **Client.** `client/src/utils/tenantTexts.ts` picks. The reader's language is `store.lang`, the one the head
  already resolved for the interface (`lang` cookie, stored choice, `TENANT_DEFAULT_LOCALE`; the browser's only when the person picked Automatic,
  `docs/i18n.md`). `useGetStartupConfig` is a `select` over the cached answer: the welcome, the footer and each
  spec's label and description, so a change of language re-reads the text with no second request and every
  consumer (picker, landing, mention list, favourites) reads one answer. `useListAgentsQuery` and
  `useGetAgentByIdQuery` lay a voice's name and description over the agent record, matched to its spec by
  `preset.agent_id`, because the author of a message, the landing and the schedule list read the agent, not the
  spec; the two cannot disagree. The expanded record (`useGetExpandedAgentByIdQuery`, what the builder edits and
  saves) is not overlaid, so a save never writes a translation back, and the builder's own basic read (`AgentPanel`) passes
  `{ localize: false }` for the same reason, and nothing here touches `instructions`: what
  the model is told does not depend on the reader.
- **The head's own text stays for the default language.** The client replaces a text only when the reader's
  language is another one the tenant gave, so an agent renamed in the builder or a welcome changed through a role
  override is not overwritten for the people who read the default language. A language the map lacks reads the
  head's text as well.
- **A tag maps to a map key** by the key itself, then its primary subtag (`en-US` reads `en`), and a bare `pt` or
  `zh` and the `zh-CN`, `zh-TW` family read the variant the head loads for them (`pt-PT`, `zh-Hans`, `zh-Hant`);
  `auto` is the browser's language, as the language setting reads it. `tenantTexts.spec.ts` checks it against
  `normalizeLocale` for every language the head ships and these aliases. It does not import `~/locales/i18n` (loading it starts
  i18next, which several data-hook specs mock out).
- **One language changes nothing.** With no `tenantTexts` every function returns the object it was given, and the
  tenant's env, `librechat.yaml` and `/api/config` are byte for byte what they were (measured, below).
- **Why the client picks and not the config route.** The `lang` cookie is written only when a person changes
  language, the stored choice is in localStorage where a server cannot read it, and a route that answered per
  language would need the config query keyed by language to refetch on a switch.
- **Tests** (fork): `packages/api/src/tenant/texts.spec.ts` (every field, the apostrophe escape, every malformed
  shape, the size cap, the footer-only view), `config.spec.js` (carried, absent for one language, absent for an
  anonymous caller), `shared-links/config.test.ts`, `client/src/utils/tenantTexts.spec.ts` and
  `client/src/data-provider/__tests__/tenantTexts.test.tsx` (a real query client: English, Italian, a language the
  tenant lacks, a switch without a fetch, a caller's own `select`, one-language identity, the agent hooks).
  `Agents/__tests__/queries.test.ts` and `useAgentsMap.spec.tsx` now render inside a `RecoilRoot`, which the
  app always has.
- **Measured on a throwaway stack** (own Mongo, ports 3094 to 3097, a bilingual `homebase` fixture, a real
  browser, `~/.cache/renders/lor571/`, not committed): `lang=en` shows the English welcome, footer, picker rows,
  `@` list, landing name and message author ("Acme (work)"); `lang=it` the Italian; no cookie with
  `navigator.language` en-US the default (Italian); `lang=de` the default text under a German interface; a switch in
  Settings re-reads the text with no `/api/config` or `/api/agents` request; the stored agent's `name`,
  `description` and `instructions` are identical for `lang=it` and `lang=en`. A one-language tenant: both
  fixtures render the same 31 and 27 files as `main`, and `/api/config` on this image equals `main`'s, byte for
  byte, once the build stamp and the agent ids two databases mint are normalised.
- **Not covered.** Push notification text, a scheduled chat's title and a voice's own writing are not translated.
  The unauthenticated `/api/config` has no `customFooter` and no `tenantTexts`, so the login page is unchanged. The
  marketplace is off for these tenants (`interface.marketplace.use: false`) and its listing is not overlaid; the
  favourites list reads the overlaid agent list and falls back to an unlocalized single fetch only for an agent the
  person cannot list.
  A script or region the tenant did not list (`zh-Hant` against `zh-Hans`) reads the default language.
- **A merge of upstream must keep** the `tenantTexts` field of `TStartupConfig` and `TSharedLinkStartupConfig`
  (`packages/data-provider/src/config.ts`), the `getTenantTexts` read in `routes/config.js`, the `select` in
  `useGetStartupConfig`, `useGetSharedStartupConfig`, `useListAgentsQuery` and `useGetAgentByIdQuery`: a dropped
  one shows as one surface staying in the default language while the others change.

## The artifacts page: what an agent publishes for the owner to look at (2026-10-19, LOR-617)

An agent that wants a decision on a sketch, a set of options or a diagram publishes it as an artifact: a directory
with `index.html`, whatever it references, an `artifact.json` manifest and an optional `thumb.png`, in the
tenant's artifacts directory (`artifacts.dir`, default `~/.local/state/agent-artifacts`). The head lists the open
ones and opens one full screen, from the phone too. Layout and wording are the decision row of 2026-10-19
(`docs/design/DECISIONS.md`). Behind `features.artifacts` (default off, `docs/tenants.md`); nothing is mounted and
the routes answer 404 without it.

- **Where it lives.** `/artifacts` (the list) and `/artifacts/<slug>` (one, full screen), an icon with a count in
  the left rail (`useUnifiedSidebarLinks`, `NavLink.badge`), the components in
  `client/src/components/PublishedArtifacts` (not `Artifacts`, which is upstream's own code-artifact panel). The entry
  shows only where `/api/config` says `artifactsEnabled`, true when `TENANT_ARTIFACTS_DIR` is set.
- **What reaches the head.** `render` bind-mounts the artifacts directory read-only at `/artifacts`
  (`ASSISTANT_ARTIFACTS` in `compose.env`) and writes `TENANT_ARTIFACTS_DIR=/artifacts` plus
  `TENANT_ARTIFACTS_RETENTION_DAYS` and `TENANT_ARTIFACTS_NOTICE_DAYS` into `librechat.env`. Nothing in the head
  writes there. Since LOR-649 it also writes `TENANT_ARTIFACTS_URL` (the artifacts service's loopback address, the
  api container runs on the host network) and `ARTIFACTS_API_KEY` (`secrets.env`: the service's one bearer, in the head's
  env like every credential the tenant declares). The service (`packages/artifacts`, `docs/servers/artifacts.md`) is the one writer
  of the directory; the head still reads it from the mount and posts only "it was opened".
- **Seen.** The list's "new" badge means not yet opened, not younger than a day. Asking for an artifact's ticket is
  opening it: the route posts `POST /artifacts/<slug>/seen` to the service (best effort, 3 s; a service that is down
  leaves the artifact unseen and opens it anyway), the service writes `seenAt` into `artifact.json`, and the manifest
  the list reads back carries `seen`. The client reads the list again when a ticket arrives. A replaced artifact is
  unseen again. The route stays `GET` only: the one write is the call out to the service.
- **The routes** (`api/server/routes/publishedArtifacts.js`, `services/publishedArtifacts.js`), `GET` only:
  `/api/artifacts/items` (manifests with `seen`, newest first, with the two day counts), `/items/:slug/thumb`,
  `/items/:slug/ticket` (all three need the session), `/view/:ticket/` (the frame, no session) and `/view/:ticket/*path` (the
  artifact's own files, no session).
- **Why a ticket.** An artifact is a page an agent wrote, and its script is not trusted. A frame cannot send the
  session's Bearer token, so the page asks `/items/:slug/ticket` with it and gets a path
  `/api/artifacts/view/<slug>.<expiry>.<signature>/` (the frame, below). The signature is an HMAC of slug and expiry under a key
  derived from `JWT_SECRET` with a label of its own (so it is never a valid token for anything else), valid for an
  hour, compared in constant time. It sits in the path, not the query, so the artifact's relative links
  (`style.css`, `img/a.png`) resolve under it. Every refusal (bad, expired or foreign ticket, a missing file, an
  unconfigured deployment) is the same bare 404.
- **One standard frame (LOR-758, `docs/design/brief-artifact-frame.md`).** `/view/<ticket>/` answers a small shell document, not the
  page: a sheet (a hairline box with a 12px radius, the head's `presentation` ground and `surface-primary` sheet in light and dark, the
  width cap and side insets of `PAGE_FRAME`, 20px above and 16px inside on a phone, 24px each from 768px) whose one child is the
  artifact's `index.html` in a nested iframe with the same `sandbox`. The head's viewer frames the shell (`?theme=light|dark` from the
  head's own theme, so a change of theme reloads it) and "Open in a new tab" opens the same address with no `theme`, so the shell
  follows the system setting there and the frame is the same. Every `text/html` file under a ticket is sent whole (a `200` with its
  own length, never a range) with one `<style>` put in after the doctype and `<head>` start tag (`services/artifactFrame.js`,
  `injectReset`): `html,body{margin:0!important}` and the theme's `color-scheme` (the page's own CSS wins over that one), so a page that
  asks for its own outer margin gets the frame's inset and nothing more, and a page that paints no background shows the sheet's ground
  with the theme's text colour. A page larger than 16 MiB is sent as it is. **Who may frame it.** The agent's page does not carry
  `frame-ancestors 'self'` and drops the app's `X-Frame-Options: SAMEORIGIN` (its parent would be an opaque-origin document, which
  Chromium matches against nothing), so the route refuses a frame by what the browser says instead: a request whose `Sec-Fetch-Dest` is a
  frame (`iframe`, `frame`, `embed`, `object`, `fencedframe`) is answered only when `Sec-Fetch-Site` is `same-origin`, for the shell and
  every file under the ticket (`mayBeFramed`); a page of another site, or another port of the same host, gets the bare 404. A tab, a
  download, a script or an image the page itself asks for, and a client that sends no fetch metadata, are not frames and are not
  refused. The headers are the browser's, a page cannot write or hide them (`publishedArtifacts.frame.spec.js` measures it in Chromium,
  with the attacker's page at the ticket's own path, with and without a referrer). **So the shell is not sandboxed:** it is a
  real-origin document that holds no script (its policy is `default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'` plus
  `frame-ancestors 'self'`, no `sandbox`, its text escaped), and the head's viewer frames it with no `sandbox` attribute; a sandboxed
  shell would have an opaque origin and its frame of the page would look like another site's. The agent's page, the shell's one child,
  is sandboxed by the `sandbox` attribute of that frame and by its own policy, with no `allow-same-origin`, and cannot reach the shell
  or the head above it (the same spec). The cost is that a page cannot frame another file of its own artifact (its frame is opaque and
  so cross-site): it can link to it, open it in a tab and load its images, styles and scripts. The shell wears the other headers of the
  route; it carries a copy of the head's tokens, which `artifactFrame.spec.js` compares with `packages/client/src/theme/defaults.css`
  (and the insets with `PAGE_FRAME`). The questions are never the page's: `ArtifactQuestions.tsx` is a card under the shell with the
  sheet's width, side inset, hairline and radius, and the `publishing-artifacts` skill tells an agent not to draw its own.
- **Why the script cannot use the session.** Every file under `/view/` but the shell carries
  `Content-Security-Policy: sandbox allow-scripts allow-popups allow-forms` (and `frame-ancestors 'self'` on all of them but the page):
  no `allow-same-origin`, so the document has an opaque origin, in the frame and in its own tab alike (the header
  applies to a top-level load too). The page's frame inside the shell has the same `sandbox` attribute. Its script cannot
  read the head's `localStorage`, `sessionStorage`, cookies or IndexedDB, cannot reach the parent page, and a
  credentialed request to `/api` is not readable (the head's `cors()` answers `*`, which a browser refuses with
  credentials) and does not carry the `SameSite=Strict` refresh cookie. `nosniff` keeps a file of an unknown type
  from being run as another, `Referrer-Policy: no-referrer` keeps the ticket out of any request the artifact makes.
  `api/server/routes/__tests__/publishedArtifacts.sandbox.spec.js` runs this in a real Chromium against the real route
  (skipped with no browser installed), with a control page that does read the storage so the probe can fail.
- **Which file is served.** A request names path segments; none may be empty, start with a dot, hold a separator or a
  control character, and the path is bounded. The real path of what they name must stay under the artifact's own real
  directory (a symlink out is refused, one that stays inside is followed), the artifact directory itself must not be a
  symlink, and the file is opened without following a final symlink and without blocking on a FIFO, then checked as a
  regular file of at most 50 MB from its descriptor, whose `/proc/self/fd/<n>` target must still sit under the artifact's
  directory (a directory swapped for a symlink between the path check and the open cannot be raced past). The body is
  streamed with `pipeline`, so an aborted download closes the file, and stops at the size the header promised. The type comes from a table of extensions, anything else is
  `application/octet-stream`.
- **Byte ranges (LOR-751).** Every file carries `Accept-Ranges: bytes`, because Safari and iOS WebKit play audio and
  video only from a server that answers a range: one range gets a `206` with `Content-Range` and only those bytes, a
  range that starts past the end (or a zero-length suffix, or any range of an empty file) a `416` with
  `Content-Range: bytes */<size>`, both with the same isolating headers and after the same ticket check. Several ranges
  (no multipart), a header that does not parse (`bytes=5-2` included), another unit and any `If-Range` (these responses
  carry no validator) get the whole file with a `200`. The header is parsed in the route, not with Express's
  `req.range`, whose parser answers "unsatisfiable" for a malformed header too. A `206` adds `no-transform` to its
  `Cache-Control`, which keeps the app's `compression()` from gzipping a slice of a text file under a `Content-Range`
  that names the plain bytes.
- **The push.** A new artifact is pushed once by the escalation service (`packages/escalation/artifacts-watch.mjs`,
  which holds the VAPID key), tagged `artifact-<slug>` so LOR-600's close works: handled on one device, closed on the
  rest, and closed everywhere when the artifact is. The service worker (`client/sw/tenant-push.js`) learned one field,
  `path`, a path on this origin the tap opens (`/artifacts/<slug>`); anything that is not one is ignored.
- **A ticket is renewed, not kept.** The page asks for a new one ten minutes before the hour is up (never sooner than a
  minute), which gives the frame a new address and reloads it; the alternative is an artifact whose images stop loading.
  A visit always mints its own.
- **Several users.** An artifact belongs to the person it was published for (`userId` in its
  manifest, none meaning the owner's). `services/publishedArtifacts.js` takes the signed-in `req.user` in `listArtifacts`,
  `readManifest` and `readThumb` and answers as if another person's artifact did not exist (a call that names no user sees
  nothing); the list, thumbnail and ticket routes pass it, and `markSeen` signs the person for the audience `artifacts`
  (and sends nothing without an identity). `ownsRecord` and `isOwner` in `services/tenantAccess.js` are the rule, cross-checked
  by a spec against `packages/core/scope.mjs`. `/view/<ticket>/` keeps no session: a ticket is minted only for an artifact the
  session owns.
- **Sharing (LOR-759).** An artifact is private to the person it was published for until they share it, from the viewer's Share button,
  with chosen people of the installation or with everyone in it (`share: { everyone, users }` in the manifest, written only by the
  artifacts service, which refuses anyone but the owner). `services/publishedArtifacts.js` reads the mount with one rule, `roleOf`:
  `owner` (`ownsRecord`), `reader` (shared with everyone, or with the signed-in person's account id) or nothing, which is "not found"
  as before. Every read goes through it: the list (rows carry `role`, the owner's `shared`), the ticket, the thumbnail and the answers
  module's own read, so a person it was not shared with gets the same 404 on each, and unsharing removes it on the next load. A
  reader gets no `share` and no other person's id, and `seen` is theirs (`seenBy`, recorded by the service when their ticket is asked
  for). **A reader changes nothing**: the answers and postback routes answer 403 `ARTIFACT_READ_ONLY` before any service call, and
  `ArtifactQuestions.tsx` draws the owner's answers as text with no control, under a "Read only" bar. The writes are a router of their
  own, `routes/publishedArtifactShare.js` (the page's read router stays `GET` only), session-bound and the owner's alone:
  `GET`/`POST /api/artifacts/items/:slug/share` (the share by name; `POST { everyone?, users? }` replaces it at the service as the
  signed-in person, the head first checking that every id is an account of this head and never sending the owner's own) and
  `GET /items/:slug/people?q=` (at most ten accounts whose name or address matches, the owner excluded and only people whose role
  shows the Artifacts section, searched with the upstream principal search, never the people picker's permission). The dialog
  (`ArtifactShare.tsx`) saves each change as it is made. The push for a share goes through the escalation service, not here
  (`docs/servers/artifacts.md`, "The push").
- **The public link (LOR-760).** The Share dialog's "Anyone with the link" choice (the one General access select, LOR-876) calls `POST /api/artifacts/items/:slug/public
  { enabled }` (`routes/publishedArtifactShare.js`), which asks the artifacts service, as the signed-in person, to write or remove
  `publicToken` in the manifest (`docs/servers/artifacts.md`, "The public link"). The head only reads it: `GET /api/artifacts/public/
  <slug>/<token>/*path` (`routes/publishedArtifacts.js`) checks the token against the manifest on every request (`isPublicLink`,
  constant time, 32-character base64url shape) and then runs the same `serveArtifact` as `/view/<ticket>/`: same shell, sandbox,
  headers and `mayBeFramed`, plus `X-Robots-Tag: noindex, nofollow`, and `artifact.json` is a 404 there and under a ticket. Off or closed is a 404 on the
  next request; every refusal is the bare `ARTIFACT_NOT_FOUND`, except a person following the link itself in a tab (`Sec-Fetch-Dest:
  document`, `Sec-Fetch-Mode: navigate`), who is redirected to the head's public page `/artifact-unavailable` (LOR-879,
  `ArtifactUnavailable.tsx`, signed in or not like `/share/:id`; it says the same thing whatever the reason). The owner's viewer shows a "Public link on" mark (`artifact-public`).
  `publishedArtifacts.public.spec.js` covers on, off, closed, guessed tokens, the paths that must not answer and the framing rule.
- **Questions (LOR-728).** An artifact may carry `questions` (`docs/servers/artifacts.md`, "Questions"); the manifest the head reads then
  holds each one with its `answer`, the conversation it came from (`conversationId`) and when its answers were posted (`postedAt`).
  `readManifest` returns them clipped and checked (`readQuestions`: a malformed question or an answer outside a choice's options is
  left out), with `answered` and `total` (required questions), `optionalAnswered`, `optionalTotal`, `complete` (every required one answered) and `allAnswered`; the list carries the counts only, the ticket route the questions too. The list row
  says "N of M answered" and the full-screen page draws the questions in a card over the bottom-right corner of the visible area (`ArtifactQuestions.tsx`, LOR-876; since LOR-878 the frame has no width cap, the sheet is as tall as the page, which posts its height from the script `artifactFrame.js` adds, and the area under the header is what scrolls, so the card stays in the screen's corner; a page that posts nothing keeps the full-height frame with its own scroll; the card collapses to a pill that still says the count, is open while a required question is unanswered or a partial send waits, collapsed otherwise, Escape collapses it, and on a phone open it is a sheet over the lower 60%; a page with no questions has neither card nor pill; a choice is buttons
  with `aria-pressed`, an open question a textarea and a Save button, no drop-down). **The one write is a router of its own**,
  `routes/publishedArtifactAnswers.js` (the page's other router stays `GET` only, and its spec says so), session-bound:
  `POST /api/artifacts/items/:slug/answers` (`{ answers, locale }`) and `POST /api/artifacts/items/:slug/postback`. Each goes to the
  artifacts service as the signed-in person (`services/publishedArtifactAnswers.js`: the head's key and, with several users, their
  signed identity, so an artifact that is not theirs is the same 404 as one that does not exist) and, once every question is answered (or, when only optional ones are left, the person presses "Send answers", which is the `postback` route),
  the head posts the answers into the artifact's conversation **in process**, as the assistant: `postNote` of `routes/tenant.js` (the inbox
  route's own writer, factored out of it, with `once`), under the session's user id, so only into one of their own conversations. The
  message id is derived from the artifact, which makes a retry write nothing twice; the service then records the post
  (`POST /artifacts/<slug>/posted`). A post that cannot be made (`gone`, `failed`, no conversation named) never undoes the answers: the
  route says which, and the page offers the same words as a prompt (`/c/<conversation>?prompt=...`) and a button that tries again. The
  message is worded in English or Italian from the `locale` the page sends (the head has no server-side catalog).
- **Not covered.** Each artifact's own expiry (LOR-877: `expiresInDays` at publish, default `artifacts.retentionDays`, or never) is deleted by the publisher's sweep, the page only says when: the row's «Expires on <date>» from day one, amber in the last `retentionDays - noticeDays` days of it, nothing for an artifact that never expires. The owner can delete an artifact from its viewer or its row (`POST /api/artifacts/items/:slug/close`, `closeArtifact` in `services/publishedArtifactShare.js`, after a confirmation); the ticket's own expiry is `ticketExpiresAt`, since `expiresAt` is the artifact's. A ticket outlives a closed artifact for nothing: the file is read at each request, so a deleted
  artifact is a 404 at once.
- **A merge of upstream must keep** `routes/publishedArtifactShare.js` with its mount, `roleOf` in `services/publishedArtifacts.js`, `services/artifactFrame.js` and the shell and page branches of `serve()` in `routes/publishedArtifacts.js`, `routes/publishedArtifactAnswers.js` and their mounts in `api/server/index.js` and `routes/index.js`, `postNote` on `routes/tenant.js`'s export,
  `artifactsEnabled` in `routes/config.js` and `TStartupConfig`, the `artifacts` and `artifact-unavailable` routes in `client/src/routes/index.tsx`,
  the `badge` on `NavLink` and its drawing in `ExpandedPanel.tsx`, the `path` handling in `tenant-push.js`, and the `user`
  argument of `listArtifacts`, `readManifest`, `readThumb` and `markSeen` (an unscoped list on a multi-user head shows every
  person's artifacts to everyone).

## Invite and reset links: a person is added, and a password reset, with a link (2026-11-01, LOR-780)

All `TENANT-ONLY`, on wherever the tenant layer is (`TENANT_ACCESS`); the account of what it does and who may is `docs/multi-user.md`, "Adding a person with a link", and the
decision is the row of 2026-11-01 in `docs/design/DECISIONS.md`. No schema of `data-schemas` is added (nothing shared is rebuilt): a link is a record of the existing
`Token` collection (types `tenant_invite` and `tenant_reset`, `expiresAt` TTL, the token's SHA-256 in `token`, the role name and the maker in `metadata`), and under
`google-sso` the addresses an administrator invited are kept in one small native model, `TenantInvited` (`email`, `expiresAt`, `invitedBy`).

| File | What |
| --- | --- |
| `api/server/services/tenantInvites.js` | `createInvites(deps)`: `mint`, `inspect`, `redeem` (claims the record with one `findOneAndDelete`, puts it back when the database fails after the claim), `list`, `revoke`, `isInvitedAddress`; `defaultInvites()` binds the head's models; the spec runs it on an in-memory MongoDB |
| `api/server/services/tenantAccess.js` | `rosterRoleOf(email)` (the declared role that lists an address, read from `TENANT_ACCESS`), `mayManagePerson(actor, email)` (`users.manage`, never the owner, an administrator for anyone else, anyone else only for a person who holds no capability they lack) |
| `api/server/routes/tenantInvites.js`, `middleware/limiters/tenantInviteLimiter.js` | `/api/tenant/invites`, mounted before `/api/tenant` in `server/index.js`: `POST /`, `GET /`, `DELETE /?email=&kind=` behind `requireJwtAuth`; `POST /inspect` and `POST /redeem` with no session and a 30-in-10-minutes limit. `redeem` of an invite calls `setAuthTokens` (the cookies a login sets); of a reset it does not (a second factor stays in force) |
| `api/strategies/openidStrategy.js`, `api/server/middleware/checkDomainAllowed.js` | accept an address `isInvitedAddress` says an administrator invited, besides `isEmailDomainAllowed` (the two domain checks; false with no read where there is no tenant layer) |
| `client/src/components/Auth/AcceptInvite.tsx`, `routes/index.tsx` (`/invite`), `routes/Layouts/Startup.tsx` | the page behind a link, `/invite#<token>`, inside the sign-in layout: the token is in the fragment and is posted in a body; one page for an invite and a reset, and for Google a button |
| `client/src/components/TenantSettings/people/` (`invites.ts`, `LinkPanel.tsx`, `LinkDialog.tsx`, `AddPersonDialog.tsx`, `RoleCard.tsx`), `areas/People.tsx` | Add person ends on the link (made once its change is applied); a row offers Invite link or Reset password and says "No account yet" / "Link valid until" |
| `client/src/locales/{en,it}/translation.json` | `com_tenant_settings_people_link_*`, `..._person_*link*`, `com_tenant_invite_*` |

`ALLOW_REGISTRATION` and `ALLOW_PASSWORD_RESET` stay `false`: upstream's own registration, invite-by-email and reset-by-email routes are not used and stay closed, so this is the only door.

## The root voice's face (LOR-1012, LOR-1015)

All `TENANT-ONLY`. The tenant file renders one variable, `TENANT_FACE` (`{ default, palette, words? }`, `features.face`, on by default; `docs/tenants.md`, "`persona.personality`
and `features.face`"). `api/server/services/tenantFace.js` parses it once per value and refuses a palette colour that is not a 6-digit hex (it ends up in a style attribute);
`/api/config` carries it as `face` to a signed-in person only, and without it the head has no face. The client draws it from `client/src/components/Face`: `Face` is
the drawing (nine expressions, the palette as custom properties, a transition on the motion tokens between expressions, loops only inside
`prefers-reduced-motion: no-preference`), `RootFace` is the face where a surface's mark would be, with the mark as its `fallback` when the tenant or the person has
the face off (`useRootFace`, the person's switch being `store.showFace`, per device). `faceSpec.js` is a copy of `packages/core/brand/face.mjs`'s geometry, which the fork
cannot import; `packages/core/face.test.mjs` fails when the two differ. The expression follows the activity store (`hooks/Activity`): `Face/faceModel.ts` is the pure rule (thinking and writing think, a tool works, a browser browses, waiting for the person waits, a failed turn is sorry until the next turn starts, `done` shows for a moment when work ends, `listening` while the open chat's composer holds a draft; an expression stays at least `FACE_MIN_HOLD_MS`), `useFaceExpression(conversationId?)` (loaded on demand through `Face/LiveFace`, so avatars do not import the activity store) owns its one timer, and `faceModel.spec.ts` replays the activity suite's recorded turns (`hooks/Activity/__fixtures__/recordedTurns.ts`) through it. The face stands where the root voice's mark was: `RootAvatar` swaps it in for an avatar drawn from an image address when that address is the root voice's own (`useRootVoice`: the picker's `softDefault` spec, or a tenant's only one; a client voice never matches), which covers `URLIcon` (the picker, the header's selector, `ConvoIconURL`), `ConvoIcon`, `MessageEndpointIcon` (the bubbles); the sidebar rows and the header follow their conversation's activity (`liveFace`), a menu row or a bubble rests; `Landing` draws it at 96 px above the greeting; and `Parts/EmptyText` draws it with its line (after `LOADING_LATE_MS`) for the root voice's leading working answer, in place of the dot. A pending button keeps `InlineMark`, a client voice keeps its avatar, and the tenant's or the person's switch off gives every surface its old mark. The composer draws no root-voice mark of its own, so nothing is added there; the face listens from the header and the new chat. The PWA icon, the maskable icon and the favicon are not changed here (LOR-1064).

## Quick prompts: suggested first messages under the greeting (2026-11-01, LOR-762)

All `TENANT-ONLY`, on only with `features.quickPrompts` (`docs/tenants.md`, "`features.quickPrompts` and the `quickPrompts` block"); the design is
`docs/design/brief-quick-prompts.md` and its rows of 2026-11-01 and 2026-11-30 (LOR-973) in `docs/design/DECISIONS.md`. The tenant file renders one variable,
`TENANT_QUICK_PROMPTS` (`{ max, model, fallback }`); without it the route answers 404, `/api/config` says `quickPromptsEnabled: false`, no job is armed and the
screen draws nothing.

**The screen.** `client/src/components/Chat/Landing.tsx` no longer draws the voice's description (`entity.description`, a model spec's description, the
conversation's `greeting`) or, since LOR-973, the voice's contact line (`AgentContact`) on the new chat screen; only the temporary chat keeps its own line. `Chat/Input/ConversationStarters.tsx` is now the
quick prompts, mounted by `Landing` under the greeting (it used to sit above the composer in `ChatView` and read the agent's, the model spec's or the
assistant's fixed `conversation_starters`: those are no longer read). Since LOR-973 it draws a grid of cards, two columns from the `sm` width and one below it (one
card alone is a single narrow column, an odd last card spans both), each with up to two lines of text and a meta line: an icon and the kind (`Follow-up`, `Related`,
`Waiting`) and the conversation, run or schedule it comes from (`origin`); a tenant's fixed prompt has no meta line. **A tap never sends**: `useSubmitMessage` is not
imported. A follow-up with a `conversationId` writes its words into that conversation's draft (`setDraft`, after any draft already there) and navigates to `/c/<id>`,
whose composer restores the draft; any other card sets the form's `text` and focuses `#prompt-textarea`. The set is read with `useQuickPromptsQuery`
(`data-provider/QuickPrompts`), one request that never waits the screen: no answer yet draws nothing, a failed read draws nothing.

**What is stored.** One document per person in the native collection `quickprompts` (`api/server/services/quickPrompts/store.js`): `user`, `prompts[]`
(`text`, `source`, `kind`, `ref`, `origin`), `computedAt`, `attemptedAt`, `coveredUntil`, `inputsHash`, `model`, `cleared`. No mongoose model of `data-schemas` is
added, so nothing shared is rebuilt. It is deleted with the person (`UserController.deleteUserController`) and never backed up: it is rebuilt.

**Reading** (`GET /api/tenant/quick-prompts`, `services/quickPrompts/read.js`). One document read. A set is shown unmarked up to 7 days after `computedAt` and dropped
after; a prompt about a run that is no longer open (dispatch's own list for the person, 1.5 s bound, kept when dispatch does not answer) or a schedule that is gone is
left out, and so is a follow-up whose conversation is gone or was updated after `computedAt` (the person already took it further); a prompt of a source this version does
not draw (`recent` and `again`, written before LOR-973) is left out until the job writes the next set; never more than `max`. A follow-up carries `origin` (the conversation's
title) and `conversationId`. A person with no conversation at all gets the tenant's `fallback`; a person with history and no set gets none.
`DELETE /api/tenant/quick-prompts` is "Clear suggestions" (Account settings, `SettingsTabs/Account/ClearSuggestions.tsx`): the set is deleted, `cleared: true`
stays so the job skips the person. There is no way back in this version (a later off switch needs no migration).

**The job** (`services/quickPrompts/job.js`, armed by `index.js` after the schedule engine, a 5 minute tick, at most 5 people per tick). A person is looked at only with a
conversation in the last 7 days. Their last conversation must have been quiet for 30 minutes, there must be activity the last attempt had not seen
(`coveredUntil`), and the last attempt (a failed one too) must be an hour old: `attemptedAt` is written first, as the claim, so two processes cannot both compute
a person inside the hour and a failure is retried at the next slot. With no model (`models.services.quickPrompts`, by default the title model) the job does not arm
and logs it.

**The digest** (`digest.js`), bounded and built before any model call: the titles of the last 30 days of conversations with the person's **root voice**
(`startVoice`, so a client voice's conversations and schedules are never read), grouped, newest first, at most 15, each with the newest conversation of its title and
when it last moved (`ref` and `at`, which the model is not shown). The newest 8 of the last 14 days also carry where they stand (LOR-973, the owner's choice): the
person's first request in that conversation (`asked`, 240 characters) and the end of the assistant's last reply that is not an error (`ended`, its last 400
characters, the text parts of an agent's `content` only, never its thinking or tool calls), two indexed reads of `messages` per conversation, each with the person's
id; no other message is read, and a text carrying `[REDACTED:...]` is left out whole. At most 5 open runs (dispatch, the person's signed identity);
at most 5 schedules that failed, stopped or are due within a day; at most 20 items of the person's own memory bank (`memoryBrowser.listMemoryForDigest`: the same
read-only bank reader as the memory page; an item tagged `client:<x>`, an invalidated one and one carrying `[REDACTED:...]` are skipped). Every query carries the
person's id. The digest is never logged (the log keeps the id, the model, the token counts and the outcome). Its hash includes `max`, the model and each topic's
last activity and where it stands, so a changed setting or new activity in a conversation recomputes and an unchanged digest stops before the model (`inputsHash`).

**The model** (`model.js`): one short completion, `{"prompts":[{"item","text"}]}`, through the LibreChat endpoint the model reference names (`TENANT_MODEL_PROVIDERS`,
`tenantModel.resolveRef`) with `getProviderConfig(...).getOptions` and a request that carries the person and the app configuration, the way a conversation's title is
made. A model on a `subscription` provider is called as the person's own turn is: `model.js` first asks the Settings service for the accounts given to that person (`accountPrefixes`, their signed identity) and skips the person (`no_account`, logged, nothing shown) when there is none; the endpoint's own fetch then routes through the proxy with the person's prefix. Each prompt must name an item of the digest, fit in 120 characters on
one line, carry no redaction mark and not repeat another; at most `max` are kept, and none is padded. Since LOR-973 the model is asked for next steps, never a request the
person already made, and the job does not trust it: `restates` drops a prompt that carries every meaningful word of a conversation title or first request of the
digest plus at most three more, shares half of its meaningful words with one, or takes nearly all of its own words from a longer first request (measured on the
owner's set of 2026-11-28, where every prompt was a title rewritten as a request). The source word
comes from the item (a run or a schedule is `Waiting`, a conversation `Follow-up`, a memory `Related`), never from the model. The call is metered under
`context: 'quick-prompts'` with no conversation. Its output ceiling is 4,096 tokens: the answer is about 200, but a model that thinks first spends the same
ceiling on its thinking, and at the old 600 Haiku 5.5 on a plan returned no text at all (measured 2026-11-30).

**Specs.** `api/server/services/quickPrompts/__tests__/quickPrompts.spec.js` (a real Mongo in memory: the digest's bounds, the second person's rows never entering it, the
unchanged-hash stop, the idle-person skip, the hourly bound, the count never over `max` and never padded, the messages read and their bounds, the restatement check
on the owner's real pairs, the follow-up that moved on, the tenant fallback, the stale rule) and `memoryDigest.spec.js`; client
`Chat/Input/__tests__/ConversationStarters.spec.tsx` (a tap never submits; a follow-up opens its conversation with its words in that draft) and
`Chat/__tests__/Landing.spec.tsx` (no description and no contact line).

## The Settings area (LOR-636)

`/settings`, an entry in the left rail, drawn from the host's Settings service (`docs/servers/settings.md`,
`docs/design/brief-settings-area.md`). The head adds no logic about who may do what:

- `api/server/routes/tenantSettings.js` is a proxy at `/api/tenant/settings`, behind `requireJwtAuth`, 404 unless
  `TENANT_SETTINGS_URL` and `TENANT_SETTINGS_API_KEY` are set (read per request). It forwards only the service's own routes,
  by method and shape, with the key as a bearer and the signed identity of the person
  (`api/server/services/tenantIdentity.js`, audience `settings`); the person's own `Authorization` and cookies are never
  forwarded, response headers are dropped, the answer is `no-store`.
- `/api/config` carries `settingsEnabled` and `settingsAccess`; the sidebar entry additionally waits for `GET /state` to answer
  200, which it does only for a person holding `settings.read`, so a member sees no entry and `/settings` shows "no access".
  The entry sits in the sidebar's administration group (LOR-680): `NavLink.group: 'admin'`, drawn by `ExpandedPanel` (the icon
  rail) and `mobile/Switcher` (the phone's menu) below a hairline and a label; `useUnifiedSidebarLinks` adds the group's
  entries (Settings, Insights) only on the server's answers, so a member's list is the common one.
- `client/src/components/TenantSettings/`: the guided areas (LOR-681, LOR-682): a list of areas, one file per area in
  `areas/`, forms that pick from known sets instead of typing codes, step-by-step dialogs for adding a connector, a person, a
  role or a browser and for importing a cookie export, an "Advanced" fold per area drawn from the served schema (`x-assistant`
  label, help, `editable`); edits are staged and saved as one change with the revision the page loaded; a credential's value
  is typed in a password field, sent once and cleared before the request settles; a cookie file is read in the page, sent
  once to the service and dropped when the call settles; a job's status is polled and tolerates the restart a render causes.
  The proxy's table also forwards `/browsers`, `/browsers/:name/cookies[/preview]`, `/connectors/test` and `/image` (a `brand/` picture,
  for a voice's avatar; the `path` query may now start with `brand/`). LOR-687 to LOR-691: `Choices.tsx` (segmented control, choice
  cards), `VoiceAvatar.tsx` (the picture composed from the palette and a logo through an `<img>`), `connectors/TestResult.tsx` (the
  connection test shared by the add dialog and every saved connector), and `areas/History.tsx` as a ledger.
  LOR-785: `GET /logos/connector/:name` and `GET /logos/site/:profile/:host` are the proxy's two answers that are pictures, not JSON
  (`services/tenantLogo.js`: six image types, 128 KB, always `nosniff` and a sandboxing policy, else 404), and `components/Logo/` is the one
  component that draws a connector's or a site's logo (a letter mark in one hue of the tenant's palette until it arrives, and for good when there is
  none; LOR-935: one of Vera's own tools is an icon of the lucide set, `Logo/ownTools.ts`, never a letter), used by the Connectors, Browsers, Voices and People areas and the browser panel (`/api/tenant/browser/logo/<profile>/<host>`, `/palette`).
- LOR-932: the People view's own head reads are `api/server/routes/tenantPeople.js` and `tenantMachines.js` (see "The People view reads" and "Machines: everyone's, for the administrators").
- Specs: `api/server/routes/__tests__/tenantSettings.spec.js`, `client/src/components/TenantSettings/__tests__/`, and the
  sidebar specs (`hooks/Nav/__tests__/useUnifiedSidebarLinks.spec.tsx`, `components/UnifiedSidebar/__tests__/ExpandedPanel.spec.tsx`).
- **Connector check (LOR-772, LOR-773, LOR-785).** `api/server/routes/tenantConnectorCheck.js` at `POST /api/tenant/connectors/:server/check`
  (body `{ tool?, arguments? }`), behind `requireJwtAuth` and the neighbouring MCP routes' gate (the `connections` section and the MCP-use
  bit); a server that is not in the person's MCP configuration is 404. As the person, over the head's own logic (`getServerConnectionStatus`,
  `reinitMCPServer`, no connection code of its own), it answers the state (`connected`, `needs_sign_in`, `error`) and `tools/list` (name, title,
  description cut to 240, `readOnly` from `annotations.readOnlyHint` or null, at most 300). A `tool` is called only when the SDK's own policy
  hook (`createToolPolicyHook` over the rendered `endpoints.agents.toolApproval`: deny, ask, allow, then the mode) answers `allow` for
  `<tool>_mcp_<server>`; anything else, or no enabled policy, is a 400 `tool_not_free` and nothing is called. The call takes `arguments` (an
  object, 8 KB at most), times out after 15 seconds and never returns or logs the tool's output: the answer holds only `call: { ok, count? }`
  (`count` is the length of the first text content parsed as JSON when an array, else of its first array-valued property). The outcome
  (`{ ok, tools, asks, code?, reason?, call? }`, `asks` being the tools the policy would not let run freely) is then posted to the Settings
  service's `POST /v1/connectors/<server>/check` with the signed identity (audience `settings`); its 403 is answered as 403, and a service
  that is not configured, unreachable or failing leaves the check standing with `recorded: false`. `code` is one of `needs_sign_in`,
  `not_connected`, `tool_not_free`, `call_failed`, `timeout`; `reason` is a short English sentence the client replaces by wording `code`.
  Spec: `api/server/routes/__tests__/tenantConnectorCheck.spec.js`.
- **PostgreSQL check (LOR-834).** `api/server/routes/tenantPostgresTest.js` at `POST /api/tenant/connectors/postgres/test` (body `{ connection, readOnly? }`, `connection` the base64 JSON
  document the wizard would save as the connector's credential; 48 KB at most), behind `requireJwtAuth` and answering the app's 404 without `TENANT_SETTINGS_URL` and `TENANT_SETTINGS_API_KEY`. The Settings service decides who may: the route asks it
  for `GET /v1/connectors/catalog` with the person's signed identity (audience `settings`, `connectors.add_supported`) and runs nothing unless it answers 200 (its 403 is a 403, anything else a 502). The proof runs here because the database server is
  in this container's image: `services/tenantDatabaseProbe.js` starts the same launcher the saved connector starts (`node /app/mcp/postgres-launch.mjs [--read-only]`, `deploy/overlay/mcp`) with the connection and a `PATH` and nothing else of the
  head's environment, speaks MCP to it over stdio (`initialize`, `tools/list`, one `tools/call` of `search_objects`) and stops it, within 30 seconds. A person has one running at a time (429). The answer is
  `{ ok, tools?, call?: { ok, count? }, code?, reason? }` with `code` one of `not_connection`, `auth`, `host_not_found`, `unreachable`, `tls`, `ssh`, `database_missing`, `not_available`, `call_failed`, `timeout`, `failed`: the launcher's and dbhub's own text is read only to class
  the failure (from dbhub's `Fatal error:` line, never from the connection line it prints first) and is never returned or logged. The connection is in no log, no answer and no process argument. Specs: `api/server/routes/__tests__/tenantPostgresTest.spec.js`,
  `api/server/services/__tests__/tenantDatabaseProbe.spec.js`. The wizard's side is `components/TenantSettings/connectors/wizard/PostgresForm.tsx`, `DatabaseCheck.tsx` and `connectors/postgresOps.ts`.
- **One coding agent (LOR-1112).** omp is the only coding agent, so the head has no picker: no composer chip, no `/api/tenant/agents` route, no coding agents table in
  the Models and accounts area and no Gemini sign-in proxy. The agent's name is the one constant `AGENT_NAME` in `Chat/Agents/agentModel.ts`.
- **Plan accounts.** `api/server/routes/tenantAccounts.js` is a second proxy, at `/api/tenant/accounts`, to the same service's
  `/v1/accounts` (the Claude and ChatGPT sign-ins of the subscription proxy). Same rules as the settings proxy (404 unless the
  service is configured, bearer plus the signed identity for audience `settings` on every call, no
  cookie or `Authorization` forwarded, `no-store`), but an exact route table with the body rebuilt from the fields the service
  reads (`service`; `state` and `redirectUrl` of at most 4096 characters), the one forwarded query name `state`, and a 401 with
  nothing forwarded for a session that cannot be signed. The head holds no account, token or routing prefix.
  `TenantSettings/accounts/` draws it: `AccountsPanel` (the list with each account's state as colour, icon and words, the 5-hour
  and weekly windows as bars, a confirmed removal, empty and proxy `down`/`off` states), `AddAccountDialog` (four steps: plan as
  cards, open the plan's sign-in page in a new tab, paste the address of the page that does not load, the polled answer; the
  sign-in is cancelled at the proxy when the dialog is left unfinished) and one cached read, `useAccounts`, that the Models
  add dialog (`services` of the caller on each plan card) and the model picker share. It is drawn twice: as the `Accounts` area
  of `/settings` (an administrator sees everyone's, with owners) and as the `planAccounts` section of the person's own Account
  settings (`Nav/SettingsTabs/Account/PlanAccounts.tsx`), both only where a `subscription` provider is set up for the person's
  role (`modelChoices` carries each provider's `service`). The Models add dialog has the `subscription` kind as two cards (Claude
  plan, ChatGPT plan), no key, address or region; the Features list has `subscriptionProxy`. The picker (`useModelGroups` in
  `Chat/Input/ModelChoice/useModelChoice.ts`) drops the models of a plan the person has no account of (a failed read counts as
  none, an unknown one hides nothing) and shows a model in use that needs an account as unavailable, in words. The Usage windows
  draw one reading per plan account (`accountId`, `accountLabel`, `service` of a `kind: subscription` reading). Specs:
  `routes/__tests__/tenantAccounts.spec.js`, `TenantSettings/__tests__/accounts.*.test.*`, `Chat/Input/__tests__/ModelChip.spec.tsx`.
- **The GitHub app (LOR-813).** The installation has one GitHub App, created from a manifest, and each person connects their own GitHub to it
  (`docs/servers/settings.md`, "The GitHub app"). Both are round trips through github.com, so `api/server/routes/tenantGithub.js` owns what the
  browser does, at `/api/tenant/github`, and the Settings service decides everything else. `POST /app/start` and `POST /user/start` (behind
  `requireJwtAuth`, as the signed-in person) ask the service for the manifest or the sign-in address plus a single-use state and binding, keep the
  binding in an `HttpOnly`, `SameSite=Lax` cookie of that path (ten minutes, `Secure` behind https; `assistant_gh_app`, `assistant_gh_user`, and
  `assistant_gh_user_to`, which only says where the person started) and answer `{ action, manifest }` or `{ url }`: never the binding or the state.
  The three GETs GitHub sends the browser to (`/app/callback`, `/user/callback`, `/installed`) take no session, because the person is the one the
  service recorded with the state: `/app/callback` and `/user/callback` send `{ code, state, binding: <cookie> }` to the service with the bearer
  and no identity header, clear the cookies and answer a 302 into the head, `/settings?area=connections&tab=repositories&github=app|connected|installed` or, for
  a person who started from their own Connections page, `/settings?area=my-connections&tab=repositories&github=connected` (`returnTo` is `connections` or `settings`; an earlier
  `repositories` means `settings` and `account` means `connections`, for a return begun before the update); a missing cookie (never asked of the service), a state
  from another browser, a replay and a person who said no on GitHub are `github=error&reason=<code>` and nothing was stored. The Settings proxy
  forwards only `GET /github`, `DELETE /github/app` (forget the app here: it stays on GitHub) and `DELETE /github/user`; the old token form
  (`PUT`/`DELETE /github`) is gone. `TenantSettings/github/` draws it: `GithubApp` (state as icon and words, the accounts it is installed on as a
  `Grid`, "Install it on another account", `CreateApp`, whose manifest goes to GitHub as a real form POST the page submits itself, and
  `RemoveAppDialog`), `YourGithub` (the person's own connection), `GithubNotice` and `useGithubReturn` (the one-line notice of a return, read from
  `?github=&reason=` and then taken out of the address). `YourGithub` is drawn once, on the Repositories tab of the person's own Connections page (`Connections/repos/RepositoriesTab.tsx`,
  `returnTo` `connections`, LOR-942): it is each person's own, an administrator's included, so the administrator's Connections area does not draw it (LOR-953), and `/settings` is the head's
  own not-found for a member anyway; the Account section of Impostazioni has no GitHub section any more. That tab is offered with the page's other tabs where the Connections answer says
  `may.repositories` (on an installation with coding agents, `repositories.add`, which `dispatch.use` holds, or `settings.write`; the same rule as the list's `canAdd`, LOR-954), never after
  the list answers, which asks GitHub and can take seconds; it holds, after Your GitHub (or a line saying there is no app yet), the person's own repositories with Remove, the shared ones they are offered (the administrator's, no Remove)
  and **Add repositories**, which opens `RepoPicker`. The repository rows say whether the app is installed on each
  and what the signed-in person can do on it (`use.code` and the service's own `use.message`), with a button to connect when that is the reason; a
  repository has no key of its own any more. Specs: `routes/__tests__/tenantGithub.spec.js`, `TenantSettings/__tests__/github.test.tsx`, `repos.test.tsx`, `Connections/__tests__/repositories.tab.test.tsx`.
- **What the chat holds follows Settings (LOR-959).** The startup config (the picker's `modelChoices`, the voices, the sections), the
  endpoints, the models and the agents are cached by the client; before this, the config never expired, so an account added and given to
  the person stayed out of an open chat's model picker, and the chip drew its model with no mark, until a reload. `TenantSettings/refreshHead.ts`
  fetches them again, watched or not (`refetchType: 'all'`: the config is read with `refetchOnMount: false`, so one only marked stale while
  the person is on the Settings page would still be the old one in the chat): after every account change (`useRefreshAccounts`: a sign-in
  that ended with an account, a grant, a removal, a switch preference) and every Settings job once it has ended (`useJob`; a failed one too,
  since it may have stopped after the head restarted).
  A change another person or another tab makes reaches this one when the tab comes back: `useGetStartupConfig` is stale after a minute
  and is read again on focus. A merge of upstream must keep those two options in `client/src/data-provider/Endpoints/queries.ts`. Spec:
  `TenantSettings/__tests__/refreshHead.test.tsx`.

## The Connections page, and the MCP builder is gone (LOR-838)

The Connections section of Impostazioni (`/settings?area=my-connections`; the old `/connections` address and its `?tab=` links redirect there, keeping `tab`, the wizard parameters and GitHub's return): what a signed-in person has of their own. It is no longer a page of its own in the sidebar, and the stock settings dialog of the account menu is gone: Impostazioni is one page with the person's sections first and, for an administrator, an Amministrazione group below. The head draws it from the Settings service's person-scoped
routes (`docs/servers/settings.md`, "Connectors and browsers of one's own"); it adds no logic about who may do what.

- **Where it is.** `client/src/components/Connections/` (`ConnectionsView` the page in a `PageShell`, `PersonalEditor` the edit of one's own connector, `SignIns`, `useConnections` the one read,
  `ops.ts`), a redirect route `connections` in `routes/index.tsx` to the section, and the section itself in `TenantSettings/person/`, shown for a
  signed-in person when `settingsEnabled` and `sees('connections')`. The same section gates the proxy's `/connections` routes (`tenantSettings.js`, `requireSection('connections')`: a 403
  `SECTION_NOT_GRANTED`) and the connector check route, which now posts to the service's `/v1/connections/checks/<name>`.
- **Three tabs (LOR-922).** The page is Connectors, Browsers and Machines (`ConnectionsTabs.tsx`: underline tabs above the content (`PageTabs`), each tab with its count, arrow keys
  and Home/End to move). The tab is in the address, `?tab=connectors|browsers|machines` (an unknown one, or Browsers where browsers are off, is Connectors; the tab bar offers Browsers only where the
  profile list is drawn). The first two tabs are the page's two sections as they were (the connectors and the installation's sign-ins; the browsers), moved and not changed; the "Add a connector"
  button of the intro shows on the Connectors tab only. The connector, profile and machine wizards replace the page in place as before (`add=`, `connect=`) and leave to the tab they came from.
- **A person's own WhatsApp and Telegram (LOR-937).** The catalog step lists WhatsApp and Telegram (entries of `auth.kind: messaging`, offered on the compose profile); a card of a kind the person already has reads "Added" and cannot be picked. Picking one opens `TenantSettings/connectors/MessagingWizard.tsx` (Choose, Add, Link): Add calls `POST /linked-accounts/accounts` and follows its job (for Telegram with no application saved, an administrator enters the API id and hash there, anyone else is told to ask one), Link opens `linked/LinkAccountDialog.tsx`, the pairing steps of LOR-782 unchanged. A linked account is a row of the person's connectors (`isMessagingAccount` in `labels.ts`) with the state read from `GET /linked-accounts`, Link / Link again, and Remove through `linked/RemoveAccountDialog.tsx` (`DELETE /linked-accounts/accounts/:server`, which signs the account out first). Settings, Connectors keeps `linked/LinkedAccounts.tsx` as a read-only overview of everyone's accounts with an Owner column; it has no Link or Remove. The head's proxy forwards the two new routes (`routes/tenantSettings.js`).
- **The wizards are Settings' own.** `TenantSettings/personalScope.tsx` (`PersonalScope`, `usePersonalScope`) is a context the page provides; the shared hooks (`useSaveChange`, `useJob`, `useUndo`,
  `useBrowsers`, the refreshes) read it and call the person's routes (`/connections/changes`, `/jobs/:id`, `/undo`, `/browsers`), and the connector, Google, PostgreSQL and browser wizards, the row and the
  dialogs send no operation on a voice and never ask "who uses it": the service stamps `owner` and mounts the connector on the voices the person may use. Without a provider the scope is off and Settings
  is unchanged. A refusal is worded from the service's codes (`name_taken`, `no_voice`, a 403).
- **Administrators.** Settings > Connectors shows other people's connectors in a read-only block, by name and owner (`connectors/PersonalConnectors.tsx`, from `state.personal`); the service sends a stub
  `{ name, owner, personal: true }` at each one's index, and `isHeadConnector` is false for it, so no Settings area treats it as a connector.
- **The MCP builder is not drawn.** Following the convention for a feature the product replaces (the memories panel, the admin footers), nothing is deleted: `hooks/Nav/useSideNavLinks.ts` no longer pushes
  the `mcp-builder` link, so `components/SidePanel/MCPBuilder/` stays in the tree (a merge of upstream keeps it and must not push the link again). `useKeyboardShortcuts.ts`'s `openMCP` navigates to
  `/settings?area=my-connections` (its label reads "Open connections"); the agent builder's tool picker (`SidePanel/Agents/Tools/MarketplaceSidebar.tsx`, `ToolsMarketplaceDialog.tsx`) no longer offers "MCP server" in its "Create new"
  menu and the tenant wrapper `AddMcpServerDialog.tsx` is deleted. Nothing in the chat input's MCP menus links to the builder, and the api registers no route for it. Specs: `hooks/Nav/__tests__/useSideNavLinks.sections.spec.tsx`,
  `hooks/useKeyboardShortcuts.spec.tsx`, `Connections/__tests__/`, `TenantSettings/__tests__/connectors.personal.test.tsx`.
- **Upstream-owned files touched:** `routes/index.tsx` (one route), `hooks/Nav/useSideNavLinks.ts`, `hooks/Nav/useUnifiedSidebarLinks.ts`, `hooks/useKeyboardShortcuts.ts` (one handler),
  `SidePanel/Agents/Tools/MarketplaceSidebar.tsx` and `ToolsMarketplaceDialog.tsx` (the MCP entry), and the locale files.
- **The head's reach rule is unchanged.** `canReachConnector` already honoured `serverOwners` for any server with an owner, not only a browser mount; its spec now carries a personal connector next to the browser
  mounts and cross-checks it against `scope.mjs` (`tenantAccess.spec.js`, `tenantConnectors.spec.js`), at the picker, at execution and in `/api/mcp/*`.

## Sections and the agent builder (LOR-695, LOR-696)

`tenantAccess.js` resolves a person's sections from `TENANT_ACCESS` (`sectionsOf`, `canSee`, `requireSection`); `/api/config` carries
`sections`; `routes/approvals.js`, `memoryBrowser.js`, `publishedArtifacts.js`, `schedules.js`, `skills.js` and the MCP use routes
answer 403 `SECTION_NOT_GRANTED`. `routes/agents/v1.js` gates the builder routes (`tenantAgentBuilder`: ADMIN role passes, everyone
else needs the `agents` section) and refuses a voice to anyone but its author (`tenantVoiceReadOnly`). `AdminSettingsDialog` returns
null (`ADMIN_SETTINGS_DIALOGS_ENABLED`), the admin footers of the memory, skills, prompts and MCP panels are removed, and the MCP
panel offered add/edit/remove to the ADMIN role only (LOR-838: it is no longer drawn at all, the Connections page replaces it). The rail hooks read `useTenantSections`.

## The spend ledger, tagged, and the Usage API (LOR-704, LOR-705)

`docs/usage.md` is the reference; this is where it lives in the fork.

- **Schema** (`packages/data-schemas`): `schema/transaction.ts` gains `agentId`, `projectId`, `providerId`, `providerKind` and
  `runId` (default `null`), four indexes for period/person/voice/project reads and the unique partial index on `(runId,
  tokenType, context, tenantId)`. `TxData`, `SpendTxData` and `TransactionData` carry the same five, so `spendTokens`,
  `spendStructuredTokens`, `createTransaction` and `bulkInsertTransactions` write them without a change of their own.
  `methods/ledger.ts` (`createLedgerMethods`) adds `aggregateUsage` (one aggregation, tokens and USD per group, totals over all
  groups) and `insertRunTransactions` (one `create` per row, a duplicate key counted as "already there").
- **Tags** (`packages/api/src/agents`): `ledger.ts` reads `TENANT_MODEL_PROVIDERS` once per value and resolves a row's provider
  from its own model (`resolveModelProvider`, `ledgerTags`); `recordCollectedUsage`, `createDetachedSubagentUsageRecorder` and
  `recordFallbackTokenUsage` take a `ledger` context (voice, project, run) and spread the tags into every row, so a chat turn,
  a foreground subagent, a detached subagent, a title and a summary are all tagged. `runUsage.ts` (`prepareRunLedgerDocs`)
  prices a coding-agent run. `AgentClient.ledgerContext()` (`api/server/controllers/agents/client.js`) supplies the voice
  (`options.agent.id`) and the project (`options.chatProjectId`); `responses.js`, `openai.js` and `GeminiImageGen.js` tag theirs.
  It also supplies the endpoint, `options.agent.endpoint`, not `options.agent.provider`: `initializeAgent` sets `agent.endpoint` to the
  endpoint name (a custom one's, `claude` for a Claude plan) and then overwrites `agent.provider` with the SDK's wire protocol
  (`anthropic`), which is also the built-in endpoint's name, so an Anthropic key and a Claude plan serving the same model id would
  both have been tagged with the key's provider (LOR-960, TENANT-ONLY lines). A subagent's row carries the SDK's own `provider`, the
  wire protocol, so the head also keeps `endpointByAgentId` (agent id to endpoint name, filled in `Endpoints/agents/initialize.js`
  beside `endpointTokenConfigByAgentId`, carried by `ledgerContext()`), and `ledgerEndpoint` (`usage.ts`) resolves a subagent row by that, then the row's own `provider`.
- **Runs** (`api/server/services/tenantRunLedger.js`): `routes/tenantRuns.js` hands each list it reads to `runLedger().observe`,
  which writes the ended runs with usage and watches the person's live ones. A failure there is logged and never reaches the list.
- **Route** (`api/server/routes/tenantUsage.js`, mounted at `/api/tenant/usage`, TENANT-ONLY): scoping by `tenantAccess`
  (`accessOf(user).kind === 'admin'`). Specs: `routes/__tests__/tenantUsage.spec.js`, `services/__tests__/tenantRunLedger.spec.js`,
  `packages/api/src/agents/ledger.spec.ts`, `packages/data-schemas/src/methods/ledger.spec.ts`.
- **Conversation cost** (LOR-724): `GET /api/tenant/usage/conversation/:id` is `aggregateUsage` with a `conversationId` and the same
  `shape()` as the grouped route, after writing the conversation's ended agents (`runLedger().ingest`); the groups carry
  `agentCostUsd` and `agentSubscriptionCostUsd` (rows with a `runId`). The composer chip is `Chat/Input/SpendChip/` (`spendModel.ts`
  the pure rules, `useSpend.ts` the reads, `SpendChip.tsx`, `UsageRings.tsx` the concentric rings of LOR-755), mounted in `ChatForm.tsx` after the model chip; an agent's card cost is
  `runCost` in `Chat/Agents/agentModel.ts`. Specs: `Chat/Input/SpendChip/__tests__/*`, `Chat/Agents/__tests__/{AgentLaunchCard,launchModel}.spec.*`,
  `TenantSettings/__tests__/usage.panel.test.tsx`.
- **Ledger on**: `packages/core/render-librechat.mjs` writes `transactions: { enabled: true }` for every tenant.

## The subscription prefix (2026-10-23)

Supersedes the model bridge's signed header (LOR-701; the bridge, its route, its signer and the Account tab's ChatGPT block are gone).
`docs/servers/subscription-proxy.md` and `docs/tenants.md` (kind `subscription`) have the host's half: each person signs in to their
own Claude and ChatGPT (Codex) subscription from Settings, Accounts, the accounts live in the subscription proxy (CLIProxyAPI), and
a turn on a `subscription` provider spends only the accounts of the person whose turn it is. The head's half is TENANT-ONLY (the file
says so in its header comment, nothing goes upstream) and is one module, `packages/api/src/utils/subscriptionPrefix.ts`.

- **What the proxy needs.** It runs with `force-model-prefix`: an account stamped with a prefix is served only for a request whose
  model is `<prefix>/<model>`. An account's prefix is `accountPrefix(identity key, credential name)` (`a` and the first 24 hex
  characters of HMAC-SHA256 of `subscription-account-prefix\0<name>`, computed by the host services only, see "The pool" below); an
  account connected before the pool still carries its connector's person prefix (`u`, `subscriptionPrefix`), which the Settings service
  hands the head for that connector alone. The person is the verified session's (`req.user.id`, the identity claim `uid`).
- **Where it is applied: the last step.** `subscriptionFetch({ endpoint, user, baseFetch })` answers a `fetch` for the model client of
  an endpoint that has a subscription model, `undefined` for any other. At every call it reads the JSON body, replaces `model` with
  `<prefix>/<model>`, drops a stale `content-length` and sends through `baseFetch` (default `globalThis.fetch`, read per call).
  Nothing else in the body changes, so thinking (checked against the real `ChatAnthropic` request), prompt caching, `web_search` and every other parameter are built as before.
  LibreChat's own model name (ledger rows, token limits, the provider-map lookup, the UI, the title and memory settings) is never
  prefixed. No client value, header, body field or model output can choose the prefix; only the session user's id and the key do.
- **Decided by the model's kind, not the endpoint name.** `subscriptionKindOf(endpoint, model)` reads `TENANT_MODEL_PROVIDERS` on
  every call (absent or invalid JSON: no subscription endpoint): `subscription` when that endpoint's entry for the model has
  `providerKind: 'subscription'` (and for any model of an endpoint whose every listed model is one: a provider's own custom endpoint),
  `other` for a model of another kind under the same endpoint name (an omp gateway or a direct key on `anthropic`), which is sent
  as it is with its errors untouched. A call with no body (a model list) passes through and spends no account.
- **Its wirings.** (1) `initializeAnthropic` (`endpoints/anthropic/initialize.ts`) sets `llmConfig.clientOptions.fetch` (the Anthropic
  SDK's own option; `ChatAnthropic` spreads `clientOptions` into the client) for the built-in endpoint when its models are subscription ones (an install
  from before LOR-960; a Claude plan is a custom endpoint now). (2) `initializeCustom` (`endpoints/custom/initialize.ts`) sets `options.configOptions.fetch` for a custom
  endpoint (ChatGPT, `endpoints.custom[]` named by the provider id), over the `fetch` `directEndpoint` may have set, and, for a Claude plan (`provider: anthropic`
  in the entry, LOR-960), `llmConfig.clientOptions.fetch` the way (1) does, over the one the Anthropic client set. Every path that
  builds those clients goes through them: the agent, titles (`titleConvo`), the activity labels and the memory agent, all inside
  the person's request. (3) The cross-endpoint summarization branch of `resolveSummarizationProvider` (`agents/run.ts`) calls
  `getOpenAIConfig` itself, or the Anthropic client for a `provider: anthropic` endpoint, and does the same with `headerContext.user`; a summarizer on the agent's own endpoint reuses the agent's
  client options, `fetch` included, and a different model there is decided per request. Background jobs with no person cannot use a
  subscription provider (validation refuses it), so none is wired.
- **The error text.** One text, `SUBSCRIPTION_ACCOUNT_MESSAGE`: "This model runs on a Claude or ChatGPT subscription, and no usable
  account is given to you for it. Open Settings, Models and accounts, to connect or reconnect your own account, or ask an administrator to give
  you one, then send the message again." It replaces: a missing session user (or an id the head does not sign identities for), no `ASSISTANT_IDENTITY_KEY` (shorter
  than 32 characters), a body of a subscription-only endpoint whose model cannot be read (all three **before** anything is sent), and the proxy's
  `unknown provider for model` (the person has no account for the service) and `auth_unavailable` (their account is expired, revoked or
  cooling down). It is returned as a `400` in both providers' error shapes (`{ type: 'error', message, error: { type, code:
  'subscription_account_missing', message } }`, the top-level `message` so the Anthropic SDK shows the text alone), a status no client
  retries. It says nothing about any other person, and it is never an unprefixed request: there is no fallback. Any other error
  from the proxy keeps its status and text with the person's prefix removed from it. That text is what the model client's error carries,
  and it is **not** what the chat shows: the terminal run error observer (`agents/failures/terminal.ts`, `getUserFacingError`) recognises
  the refusal (`isSubscriptionAccountRefusal`: the code `subscription_account_missing` on the SDK error, in either provider's shape, or
  the text) and stores `{"type":"subscription_account_missing"}` after an English sentence instead of the generic
  `{"type":"upstream_model_error","status":400}`; the client's `errorCopy` (`Error/registry.ts`) maps the code to
  `com_error_subscription_account_missing` (en and it, the text above, pointing at Settings, Models and accounts). Before this, the
  person read "the model provider could not complete this request (status 400)". Spec: `agents/failures/subscriptionRefusal.spec.ts`
  (a real `ChatAnthropic` and a real OpenAI client through `subscriptionFetch`, stored text), `Messages/Content/__tests__/Error.spec.tsx`.
- **What is never sent or shown.** The prefix is computed in the head and appears only in the `model` field of the HTTP body to the
  proxy: not in a log, a header, a ledger row, a response to the browser or an error. The proxy's client key is `SUBSCRIPTION_PROXY_API_KEY`
  (`secrets.env`), a fixed credential that selects nobody. The proxy lists every account's prefixed models on `GET /v1/models`, so an
  endpoint of a subscription provider must not set `models.fetch`.
- **The pool (LOR-722).** Since 2026-10-26 the prefix is an account's, not a person's. The head does not compute one: `subscriptionFetch`
  asks the Settings service at every call, `accountPrefixes({ service, uid, email, model, account })` (`GET <TENANT_SETTINGS_URL>/v1/accounts/route?service=&model=&account=`, `model` the request's unprefixed model, `account` the one the person picked, read from `user.subscriptionAccount` only when it matches the credential-name charset,
  bearer `TENANT_SETTINGS_API_KEY`, the signed identity `x-assistant-identity` of audience `settings` built from the session's id and
  email with `ASSISTANT_IDENTITY_KEY`, byte for byte `tenantIdentity.js`), and gets `{ accounts: [{ id, prefix }] }` in the order to try
  (the account with the most room first). `service` is `claude` or `codex`, from the provider map entry of the model (`service`), never
  from the request. The request goes with the first prefix; a `429`, `401`, `403` or the proxy's "no account" answer sends the same request
  again with the next account's prefix (at most eight), and the last answer, scrubbed of its prefix, is the person's. No answer from the
  Settings service (no address or key, an error, no account given) is the one refusal text and nothing is sent. The route read is the
  head's own call: `tenantAccounts.js` forwards the browser's `next`, `PUT /:id/access`, `GET /choices[?person=]`, `sign-in/confirm` and the rest (`holders` is gone), never `route`.
  The error text above is the pool's wording.
- Specs: `packages/api/src/utils/subscriptionPrefix.spec.ts` (the rewrite, the failover, every refusal, the scrubbing, the signed ask),
  `endpoints/anthropic/initialize.spec.ts` (a real `ChatAnthropic` call: the prefixed model, thinking kept, no session user, the
  proxy's refusal), `endpoints/custom/initialize.spec.ts`, `agents/__tests__/run-summarization.test.ts`, `agents/ledger.spec.ts` and
  `packages/data-schemas/src/methods/ledger.spec.ts` (kind `subscription` is plan use, "would have cost", never spend).

## Coding agents in their conversation (2026-10-22, LOR-713, LOR-714, LOR-715)

Supersedes the tasks tray section above: the global pill (`TenantTasksTray.tsx`), the list panel (`TasksPanel.tsx`, `TaskDetail.tsx`,
`TaskLog.tsx`, `TaskObjective.tsx`), `trayBus.ts` and the one-line `TenantRunReference.tsx` (with the anchor hook) are gone; their
`com_ui_tenant_task_*` keys with them. `DECISIONS.md` has the row.

- **`structuredContent` reaches the client.** `packages/api/src/mcp/parsers.ts` keeps a tool result's `structuredContent` (a plain object, at
  most 16 KiB) as artifact `Tools.structured_content`; `callbacks.js` (both paths) turns it into an attachment
  `{ type: 'structured_content', toolCallId, structured_content }`; `BaseClient.js` keeps it on re-send; share links and imports strip it.
  A merge of upstream must keep these five touches.
- **Data.** `hooks/useTenantRunPanel.ts` (`useConversationRunsIndex`, `useRunCountsIndex`, `NO_CONVERSATION`) and `hooks/useTenantRuns.ts`
  (`useConversationRuns`, `useRunCounts`, `useConversationAgentCounts`, answers and `useTenantRunsSync` unchanged). Rows that do not name the
  conversation are dropped client-side. The pre-LOR-675 `localStorage` migration and `dismissFinished` are removed.
- **UI**, all in `components/Chat/Agents/`: `AgentChips` (mounted in `ChatForm.tsx`), `AgentLaunchCard` (drawn by `ToolResultCard` for the two start
  tools, fed by `StructuredResultsProvider` in `ContentParts.tsx`), `AgentPanel` (the shell `RightPanelHost` mounts for the `tasks` panel),
  `agentModel.ts`, `launchModel.ts`, `agentBus.ts`; sidebar marks in `Conversations/Convo.tsx`, `ConvoLink.tsx` and the "Con agenti" group in
  `Conversations.tsx`. Recoil atom `agentPanelRun` holds the open run.
- **Polish (LOR-718, 2026-10-23).** `AgentMark` draws omp's pi; `AgentLoader` is the one loader of a working agent (three dots in the accent, `motion-safe`
  only) and replaces `LoaderCircle`/`animate-spin`; the keyframe `agent-loader` is in `client/tailwind.config.cjs`. An icon is always `gap-1.5` from
  its text. A working agent is `accent-primary`, never `status-info`; `__tests__/palette.spec.ts` fails on a raw colour, a token the theme lacks or a
  stock spinner in `components/Chat/Agents/`. `research_mcp_dispatch` (`AGENT_START_TOOL`, `TenantRunKind` `research`) draws the same card labelled
  "Research", with no repo, branch or pull request line and a cost-only end strip. The class merge (`cn`) does not know `size-*`, so `AgentMark` and
  `AgentLoader` take their size from the caller and have no default.
- **Known gaps.** A run with no conversation has no chip or sidebar mark; only its push (`/c/new?task=`) reaches it. A conversation with agents
  that is not in the loaded sidebar pages is not in the floating group. The dispatch host no longer posts its start note for a run started
  from a conversation (`dispatch.mjs` `internalMaterialize`): the card is the start there; a run with no conversation still gets it.

## The walk-through's wording, content and a11y fixes (2026-10-29, LOR-729)

Product patches, all small; a merge of upstream must keep them.

- **Closed content is inert, not only `aria-hidden`.** The closed side panel's `<nav>` (`UnifiedSidebar/Sidebar.tsx`), a leaving agent chip and every collapsed
  section that was `aria-hidden` alone (reasoning, thinking, summary, attachments, workspace changes, wakeup, tool call group, activity phase group, memory
  artifacts, agent handoff, error details) carry `inert` (`inert={cond ? '' : undefined}`, React 18) beside `aria-hidden`, so axe's `aria-hidden-focus` finds
  nothing focusable. `ui/Collapse` and `SkillsSection` already did.
- **One memory.** `hooks/Nav/useSideNavLinks.ts` no longer builds the `memories` panel (LibreChat's own, with its "use memory" toggle); `SidePanel/Memories`
  stays in the tree for upstream merges. The memory is Hindsight's `/memory` page.
- **Observation that repeats its fact.** `services/memoryBrowser.js` `restatesItsSource`: an observation whose text (case and white space folded) equals a
  source fact it was built from is not returned; only a source that could be read proves it. The counts above the list are Hindsight's and still include it.
- **Models "Given to".** An offered model no role holds says "Administrators only, for now" (neutral note, `emptyNote`), never "Nobody yet" with a warning:
  an administrator may pick every model.
- **Schedules.** `useClockFormat` reads the app's language when it differs from the browser's (`clockLocale`): an Italian screen on an en-US browser is 24-hour.
  A plain cron expression (`plainCadenceOfCron`) is summarised in words; the voice, not the agent, in the form's words; a new schedule starts in
  `startupConfig.defaultTimezone` (`locale.timezone`, `TENANT_TIMEZONE`) else the browser's. A scheduled run's conversation is titled with the schedule's name
  (`metadata.scheduleName` in the fire envelope, `req._scheduleTitle` from the verified trigger, used by `Endpoints/agents/title.js` instead of a model call) and
  its header names the voice it ran on (`getDisplayValue` reads the spec whose `preset.agent_id` is the agent when the picker has no agents endpoint).
- **Model chip label.** `/api/config` carries `modelLabels` (`{ endpoint: { modelId: label } }`, the whole catalog, names only); `resolveVoiceModel` falls
  back to it, so a voice's model the role may not pick reads "Sonnet 5.5", not the id.
- **Voices a person may not use are not named.** `tenantVoices.js` `withoutHiddenVoices`: a voice description that names other voices (Vera "chiama Seaview,
  Vortex...") loses the ones the role cannot use, in `modelSpecs` and in `tenantTexts` (`filterTenantTexts`, which also drops those voices' texts);
  `localizeAgent` reads the spec's description, so the landing shows the cut text and not the agent record's.
- **Team skill form.** The Tab hint is drawn only where a fine pointer exists (`[@media(pointer:fine)]`); the "Use when" hint is Italian prose around the one
  English marker the lint requires.

### Why a merge of v0.8.9-rc1 touches thousands of files (LOR-791)

A trial `git merge -X subtree=apps/librechat v0.8.9-rc1` onto `main` (before v0.8.8 was taken in) reported 4,611 changed
files, and the same trial run on 2026-11-01 reported 4,754 with 150 of them in conflict. The subtree
shift is not at fault: every path landed under `apps/librechat/`, and the merge base was a real upstream commit
(`1df448481`, 238 commits before v0.8.8, the one the history import kept). The number is upstream's own change:
`git diff --stat v0.8.8 v0.8.9-rc1` in an upstream clone is 4,410 files, +614,000 and -113,000 lines, over 626 commits,
and 4,754 is that plus the 1,113 files v0.8.8 changed over the old base. Of those 4,410, 1,695 are added files: a new
`packages/chat` workspace (140 files), 484 new files in `packages/api/src`, 278 e2e mock specs, 258 new client components
and 117 hooks; another 2,445 are modified (`ChatForm.tsx`, for one, changed its imports, steering and restore hooks). So the
release is a refactor wave and not a path problem, and it was not cut into smaller merges.

How to take it anyway: merge v0.8.8 first (this section's merge base then moves to `v0.8.8`, and the 1,113 files of
that step no longer count), then v0.8.9-rc1 or its final alone, expecting a conflict list like v0.8.8's (about 30 files)
in the seams of the bullets above rather than in files the fork never touched. A trial is cheap and leaves no trace: add a
throwaway worktree (`git worktree add --detach <dir> origin/main`), merge there with `--no-commit`, read
`git diff --cached --name-status | cut -c1 | sort | uniq -c`, then `git merge --abort` and remove the worktree.

## Calls of one step to a browser run in order (2026-12-02, LOR-1139)

The agents SDK hands a whole tool batch to the host's `on_tool_execute` handler, and `createToolExecuteHandler`
(`packages/api/src/agents/handlers.ts`) ran it with `Promise.all`, so every call of one model step ran at once. For a
browser that is wrong: four click/type calls in one step all landed in the same field, a `navigate_page` and a
`take_snapshot` returned the tree from before the reload, a `new_page` and a `take_snapshot` of the new page found no page.

The pieces: `sequential` in `BaseOptionsSchema` (`packages/data-provider/src/mcp.ts`, also in `omitServerManagedFields`);
`createToolInstance` (`api/server/services/MCP.js`) marks `toolInstance.mcpSequential`; `mapOrderedByKey`
(`packages/api/src/agents/toolOrder.ts`) runs calls that share a key one after another, each waiting for the previous
one to settle, and the rest at once; the handler keys a call by `mcpRawServerName` when its tool is sequential; the
renderer (`packages/core/render-librechat.mjs`) sets `sequential: true` on every browser mount.

A merge of upstream must keep: the `mapOrderedByKey` call replacing `Promise.all(toolCalls.map(...))` with its key
function, the `mcpSequential` marker, and the schema field with its `omitServerManagedFields` entry.

## The fork is on zod 4 (2026-12-04, LOR-1146)

The fork's schemas (`packages/data-provider`, `packages/api`, the agent and skill management routes, the OpenAPI document)
are on zod 4 and `zod-openapi` 6, ahead of upstream, which is still on zod 3. Three things stay as zod 3 had them, because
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
