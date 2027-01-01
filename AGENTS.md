# AGENTS.md

- This repository is **public**. No client name, no person's data, no key, no internal address, in code, history or fixtures. Invented names only (`example.com`).
- **This branch is the new Vera, written from zero.** The first one is on `legacy`, still in use, with rules of its own. Nothing here imports from it, and a pull request for it has `legacy` as its base.
- **Tags `v*` and the images `ghcr.io/letsrebase/vera-*` belong to `legacy`.** Installations of the first Vera look for updates there and would take one of ours for theirs. Ours are named `app-v*` and `ghcr.io/letsrebase/app-*`.
- Text is in English, no em dashes. The interface of the product will be in Italian and English.
- **`docs/architecture.md` and `docs/experience.md` are binding.** A surface follows its section of the second. A change to one of those behaviours changes the page in the same pull request, and a difference is agreed with the owner before it is built. They are the public version: costs, risks and judgements on others stay in the tracker.
- Cards live in the team's tracker, not here. A fact a contributor needs goes in this file or in the README beside the code.
- `spikes/NN-name/` is a trial: one question, the smallest code that answers it, a README with what was measured and what stays unknown. A trial is never imported by the product.
- `third_party/omp-rpc` is a copy of omp's own Rust client (MIT), from the tag written in its `ORIGIN`. Take a new copy when omp is updated, do not edit it.
- Never use a self-hosted runner for this repository: anybody can open a pull request.

## Shape

- The README lists the folders. `server` and `runner` never depend on Tauri, and only `packages/client` knows that the core is reached through it. `ci` checks the first.
- **A rule goes in `crates/domain`, once.** Server and app both use it. Who may do what is `access::allows`; the rules of the database are a second wall behind it, never the only one and never left out.
- **Everything people write is read and written inside `Database::seen_by`.** A new table gets row-level security, a policy for `vera_app`, and a test where the query forgets its condition and still returns nothing of others.
- A migration that is on `main` is never edited: add another. Its tables belong to `vera_keeper`. A new function is revoked from `public` and granted to who calls it.
- The roles belong to the whole Postgres cluster and not to one database: a cluster holds one installation.
- A way of signing in is added or removed only after a fresh sign-in to that account on the same page (`accounts::proven`), and never through a link or a signed-in device alone. Whatever changes how an account is entered tells its mailbox (`accounts::tell`).
- Mails leave through `lettre`, whose async `timeout` bounds only the connecting: a server that accepts and then says nothing is waited for without end, so `mail::Mail` bounds each send itself. In a test, a command of the server that talks to a stand-in on the test's runtime is waited for off it (`spawn_blocking`), or both wait for ever.
- Several server processes may run. What a device has to hear of is told by a trigger of the table with `pg_notify`, ids and numbers only, and read again for each device as its person. An agent's answer is written through `begin`, `piece` and `end` of `Database`.
- A secret is kept through `Database::add_secret` and opened through `use_secret`, which writes down who did. A value is never in a list, a log or an error, and what decides where it may be sent belongs inside the sealed value. To replace a master key, follow `crates/database/src/rotation.rs`.
- Passwords of sites are not stored: they wait for the lock with the person's passkey, since today the server can open everything it keeps.
- A model account is one person's. The server owns it (`crates/server/src/models`: the sealed credential, one renewal at a time across servers, tokens, cutting); `services/accounts` does only what omp's library knows and keeps nothing. No route takes whose account it is from the request. omp writes a refused request under its logs whatever it is told: the service puts a file where that folder would be.
- Anything that runs omp's code with a credential runs in a process of one account (`places.ts`) or of one sign-in, never in the service's own: omp keeps conversations in modules that a whole process shares. Each such process calls `guard` before it imports omp, so that its only way out is the door (`door.ts`). A library that opens its own socket needs a test in `door.test.ts` that it still gets there. The limits of a renewal are in `services/accounts/times.json`: the server reads them too and waits longer than all of them, since giving up on a renewal loses the token the provider rotated.
- `services/accounts` pins pi-ai at `vera_omp::VERSION` and its own bun; `pnpm test:services` runs it against stand-ins for every provider, and a new provider of omp that cannot sign in there fails it. The server's tests of model accounts run that service: run `pnpm install` first. A stand-in of a provider is `services/accounts/test/standin.ts`.
- A guest sees only what was opened to them, one conversation at a time (`Database::open_to`). `access::allows` and the policies of the database both say it.
- `cargo test -p vera-server --test interop -- --ignored --nocapture` runs the app's core against real servers for ten minutes with cuts, stalls, restarts and removals. Run it after a change to how either side speaks; it needs `VERA_TEST_DATABASE`.
- `crates/server/tests/work` drives a server, a runner and the real omp with a scripted model. It needs `VERA_OMP` and runs the runner as it was built last, so `cargo build -p vera-runner` comes before testing `vera-server` alone. `cargo test -p vera-server --test work ten_minutes -- --ignored --nocapture` kills and cuts all three for ten minutes: run it after a change to how work travels; it prints its seed and `VERA_FAULTS_SEED` runs it again.
- A person has one chat with each agent; every other conversation is a job. The chat's id is `conversation::chat_id` of the two, which is how devices without a line start the same one, and no other id is of version 8.
- Whatever ends work for good says so with `runner::ended`, or nobody is shown that it ended.
- Whatever a computer begins has an end in the log, whoever dies: a process that is gone is said with `Report::Broke`, and a computer that loses a conversation goes through `agents::let_go`. Anything new that stays open until something else happens is closed there (`runner::close_work`).
- What a computer that joined does (`vera-runner join`, the service, the self-update) is in `crates/runner/src/computer` and `joined.rs`. Its tests are `crates/server/tests/work/join.rs`; `cargo test -p vera-server --test work service -- --ignored --nocapture` installs a real service of whoever runs it under a test's name, builds the runner twice with a test key, downloads omp and removes all of it: run it after a change to the service, the update or the removal. The text a person reads from the runner is in `words.rs`, in both languages.
- **The protocol is Rust.** Change `crates/protocol`, or a type the page reads in `crates/domain` or `crates/device`, run `pnpm types`, commit what it writes. `packages/client/src/generated` is never edited.
- The omp the product runs is `vera_omp::VERSION`, exactly that one.
- Every process of omp runs behind the wall of `crates/runner/src/wall*`, with everything it starts: what each system holds is the table in the docs of `vera-runner`. It opens what a job needs and forbids nothing by a list. Something a job turns out to need is opened there, with a try in `crates/runner/tests/omp/probe.py` that shows it opens no more. The runner works on what a job writes (its session, its cache, its copy of a repository and the bundle of its commits) as on something hostile: no link there is followed, and no git runs on the copy outside the wall. A test of the wall first shows that the try works outside, and `VERA_REQUIRE_WALL` makes a wall that cannot be made a failure.
- No key of a model reaches a session: the runner's proxy holds it and the session gets a token of its own.
- When that version changes, run `bun scripts/omp-settings.mjs` (by hand, with bun's own binary), compare with the data file of before (`cargo run -p vera-settings --example compare -- <before.json>`) and give the new settings their line in `crates/settings/data/classification.jsonl`. One without a line stays hidden.
- Then go through omp's source again for every change a path undergoes between a tool's argument and the file or address it reaches, and bring the table `TRANSFORMATIONS` in `crates/runner/tests/omp/paths.rs` and the rule in `crates/omp/src/reach.ts` up to date.
- That omp reads what the product writes is proved with the real binary: `OMP_BIN=<omp> cargo test -p vera-settings --test omp -- --ignored`, free.
- No component writes a colour or a size: they are tokens in `packages/ui/src/tokens.css`. Every text is in Italian and English, beside the component that shows it, through `words`. `packages/ui/check.ts` and biome fail when either is broken; a text that one language lacks does not compile.
- What an agent does in a conversation is drawn by `packages/conversation`. A new kind of event, work, notice or request fails `Drawn.test.tsx` until it is drawn. A yes to a permission goes only through `gate.ts`.
- A new shared component goes in the gallery in every state: `apps/gallery/src/gallery.test.ts` checks there accessibility in both themes, sizes at phone width, the keyboard, and that nothing moves without end.
- Comments say why, not what. A type or a test is better than a comment.

## Checks

- `pnpm check` and `pnpm test` are what `ci` runs. `ci` is one required check: a pull request runs only the parts it changes, `main` runs all of them and builds the app on Linux, macOS and Windows.
- `pnpm test` starts a Postgres in Docker. With `VERA_TEST_DATABASE` it uses that one, and each test makes and drops a database of its own.
- The app's screens are tested in Chrome with the core stood in at `invoke` (`apps/app/test/core.js`). `VERA_PICTURES=<folder>` writes a picture of each, `VERA_MEASURE=1` measures the built app scrolling ten thousand events on a slowed processor, and `VERA_SLOW=<n>` runs them all with the processor n times slower.
- On Linux the tests of the engine need `bubblewrap`, and on macOS nothing more. `-- --ignored what_the_wall_costs --nocapture` prints what the wall costs.
- The tests of the engine drive the real omp with a scripted model and cost nothing: `VERA_OMP=<omp of vera_omp::VERSION> cargo test -p vera-runner`. Without `VERA_OMP` they do nothing, except in `ci`, where they fail. `vera-runner chat --data <folder>` tries the engine by hand.
- The app is built with `pnpm --filter @vera/app tauri build --debug --no-bundle`. Built by `cargo` alone it opens an empty window, because it looks for the development server.
- On a small machine set `CARGO_BUILD_JOBS`: the first build compiles about 500 crates.
- `cd spikes/01-drive-omp && OMP_BIN=<real omp binary> cargo run` drives a real omp with a scripted model and costs nothing. `-- --real <model>` adds one paid turn on the person's own login. `-- --only <words>` runs one check.
- `cd spikes/02-move-a-job && docker build -t move-a-job . && OMP_BIN=<real omp binary> bun main.ts` moves a job between two containers. It needs Docker and costs nothing.
- `cd spikes/03-assistant && OMP_BIN=<real omp binary> bun main.ts` checks what the model of an assistant receives and costs nothing. A model as argument adds eleven paid conversations.
- `cd spikes/04-accounts && bun main.ts` walks through accounts with a real Chrome and a real Postgres. It needs Docker and costs nothing.
- `spikes/05-memory` compares searches on an export of a real memory. The export and its answers stay in a folder outside the repository, always: read its README first.
- `cd spikes/06-slow-network && bun main.ts` uses the app through a bad network. It needs Chrome and costs nothing. Its times depend on how busy the machine is.
- `cd spikes/07-agent-browser` needs `docker build -t vera-next-harness .` once, and every run is paid. `cd spikes/09-watch-browser && docker build -t vera-next-watch . && bun main.ts` costs nothing.
- `cd spikes/10-learned-sites && OMP_BIN=<real omp binary> bun main.ts 1 <model>` is paid. `PORTAL=1` uses the portal where things are buried.
- `cd spikes/11-provider-accounts && bun install && OMP_BIN=<real omp binary> bun main.ts` signs in to every provider of omp against stand-ins and costs nothing. `bun main.ts table` remakes its list after an omp update, `bun main.ts page` is for real accounts.
- **A stand-in for a model provider is passed to omp as its `fetch`.** Replacing `globalThis.fetch` is not enough: omp reaches Anthropic through a transport of its own, and a check would call the real provider.
- `cd spikes/12-sealed-access && docker build -t vera-next-sealed . && bun main.ts` checks the sealed accesses on invented sites and costs nothing. `bun page.ts` there is the page where a person signs in to real sites: run it only when they ask, and never open a packet of theirs.
- `cd spikes/08-one-app && npm install && npx tauri icon icon.png && npx tauri dev` opens the trial app, which measures itself.
- **A paid run uses the login of whoever starts it, and omp takes their settings with it.** Memory, advisor and goals are switched off in the settings of each trial: without that, invented conversations end up in a real memory.
- `OMP_BIN` must be the binary itself, not a version manager's shim: the checks give omp a home of its own and a shim does not work there.
