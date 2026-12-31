# AGENTS.md

- This repository is **public**. No client name, no person's data, no key, no internal address, in code, history or fixtures. Invented names only (`example.com`).
- **This branch is the new Vera, written from zero.** The first one is on `legacy`, still in use, with rules of its own. Nothing here imports from it, and a pull request for it has `legacy` as its base.
- **Tags `v*` and the images `ghcr.io/letsrebase/vera-*` belong to `legacy`.** Installations of the first Vera look for updates there and would take one of ours for theirs. Ours are named `app-v*` and `ghcr.io/letsrebase/app-*`.
- Text is in English, no em dashes. The interface of the product will be in Italian and English.
- Decisions and cards live in the team's tracker, not here. A fact a contributor needs goes in this file or in the README beside the code.
- `spikes/NN-name/` is a trial: one question, the smallest code that answers it, a README with what was measured and what stays unknown. A trial is never imported by the product.
- `third_party/omp-rpc` is a copy of omp's own Rust client (MIT), from the tag written in its `ORIGIN`. Take a new copy when omp is updated, do not edit it.
- Never use a self-hosted runner for this repository: anybody can open a pull request.

## Checks

- `ci` runs on every pull request and is required: no key in the files or in the commits, the trial app type-checks, Rust is formatted.
- `cd spikes/01-drive-omp && OMP_BIN=<real omp binary> cargo run` drives a real omp with a scripted model and costs nothing. `-- --real <model>` adds one paid turn on the person's own login. `-- --only <words>` runs one check.
- `cd spikes/02-move-a-job && docker build -t move-a-job . && OMP_BIN=<real omp binary> bun main.ts` moves a job between two containers. It needs Docker and costs nothing.
- `cd spikes/03-assistant && OMP_BIN=<real omp binary> bun main.ts` checks what the model of an assistant receives and costs nothing. A model as argument adds eleven paid conversations.
- `cd spikes/04-accounts && bun main.ts` walks through accounts with a real Chrome and a real Postgres. It needs Docker and costs nothing.
- `spikes/05-memory` compares searches on an export of a real memory. The export and its answers stay in a folder outside the repository, always: read its README first.
- `cd spikes/06-slow-network && bun main.ts` uses the app through a bad network. It needs Chrome and costs nothing. Its times depend on how busy the machine is.
- `cd spikes/07-agent-browser` needs `docker build -t vera-next-harness .` once, and every run is paid. `cd spikes/09-watch-browser && docker build -t vera-next-watch . && bun main.ts` costs nothing.
- `cd spikes/10-learned-sites && OMP_BIN=<real omp binary> bun main.ts 1 <model>` is paid. `PORTAL=1` uses the portal where things are buried.
- `cd spikes/08-one-app && npm install && npx tauri icon icon.png && npx tauri dev` opens the trial app, which measures itself.
- **A paid run uses the login of whoever starts it, and omp takes their settings with it.** Memory, advisor and goals are switched off in the settings of each trial: without that, invented conversations end up in a real memory.
- `OMP_BIN` must be the binary itself, not a version manager's shim: the checks give omp a home of its own and a shim does not work there.
