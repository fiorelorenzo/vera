# Contributing to Vera

Thank you for looking. Issues, questions and pull requests are welcome. By taking part you agree to follow the [code of conduct](CODE_OF_CONDUCT.md). To report a vulnerability, do not open an issue: use the private route in [SECURITY.md](SECURITY.md).

## Issues

Open one on GitHub. A good bug report says what you did, what you expected, what happened, and which version or commit and which install preset you run. For a larger change, open an issue first and say what you want to do, so that we agree on the shape before you write it. A question is fine as an issue too.

## Setting up

You need Node 26 (the version in `.nvmrc`), pnpm (`npm install -g pnpm`, it follows the `packageManager` field), Git and, to run a whole installation, Docker.

```sh
git clone https://github.com/fiorelorenzo/vera vera && cd vera
pnpm install --frozen-lockfile
```

The product's own code is plain Node ES modules with no build step. [AGENTS.md](AGENTS.md) is the map of the repository: what each directory does, how a deployment runs, and the traps that have cost time before. [docs/architecture.md](docs/architecture.md) draws the layers.

Work on a branch of your own, never on `main`. A git worktree keeps your branch out of a checkout you use for something else:

```sh
git worktree add -b fix/short-name ../vera-short-name origin/main
```

## Checks

Run these before you open a pull request:

```sh
pnpm run check     # syntax check of every module, locale parity, the skills lint
node --import ./deploy/test-sandbox/setup.mjs --test src/<area>/*.test.mjs   # the tests of the area you changed
```

`pnpm test` runs every test in the repository. It takes a while and starts local servers on fixed ports, so run the tests of the area you touched, and let CI run the rest. The `--import` is the test sandbox `pnpm test` also loads: it keeps a test away from your own home directory. Tests use invented fixtures only (`example.com`, `example.test`): never a real address, name or key. A change to behavior comes with a test that fails without it.

CI is the required check, named `ci`. It also scans the tree and your commits for secrets, so a credential you committed and then deleted is still found: remove it from the commit that added it, and if it was real, treat it as leaked.

## Proofs of the install path

A change to the installer, to egress, to the update path or to what an installation reaches is checked by proofs that run a whole installation inside a throwaway Docker-in-Docker host. They need Docker, Node and `pnpm install`, take a lock so two proofs never share the machine's memory (`ISOLATION_LOCK_FILE` overrides its path), and each prints a PASS line per step. CI does not run them on every pull request; run the one that matches your change (`--help` lists each one's options):

| Script | What it proves |
| --- | --- |
| `deploy/install/isolation-proof.sh` | an install from zero in a host that has no bind mount and no route to your machine, then a chat turn, a memory round trip, a browser handoff, a repository task and a browser profile's accounts; it fails if any container of the installation tried to reach outside the public internet |
| `deploy/install/registry-proof.sh --registry <prefix> --release <version>` | an install from a registry on a host that holds no image: every image comes from the release's digests, then `doctor` and a sign-in with a chat turn |
| `deploy/install/update-proof.sh` | an update, a failed update that rolls itself back, and a rollback, with a request loop, a streaming answer and a running agent in flight: no request fails and the data is as it was |
| `deploy/install/github-proof.sh` | the GitHub App: made through the manifest flow, two people connecting their own accounts, a run's token narrowed to one repository, the pull request opened as the person |
| `deploy/install/sync-proof.sh` | repeated installs and syncs with a hosted Google account, with the head not restarted for a container that had to be waited for |
| `deploy/install/connector-proof.sh`, `google-proof.sh` | the connector wizards and the Google account wizard |
| `deploy/install/browser-isolation-proof.sh` | one person's browser profiles are unreachable from another's |

The models in these proofs are a double (`@copilotkit/aimock`) and the coding agent is a stub, so they prove the install and the wiring, not a real model, a real agent or a real Google, WhatsApp or Telegram account.

## The LibreChat fork

The chat interface is a fork of LibreChat that lives in `apps/librechat` as plain files. It is outside the pnpm workspace and has its own npm lockfile and tests (Node version in `apps/librechat/.nvmrc`). Keep a change to it small and put it in the same pull request as the change that needs it.

For a change under `apps/librechat`, CI runs the `fork-gate` job: `npm ci` there, `npm run build:packages`, ESLint, `npm run typecheck`, and the Jest specs related to the files you changed. You can run the same steps locally from `apps/librechat`.

Upstream comes in by merge, never by rebase, with `node deploy/fork/sync.mjs` ([docs/fork.md](docs/fork.md)). A fix for a bug that is also in upstream LibreChat is best sent to LibreChat first.

## Commits and pull requests

Commits follow [Conventional Commits](https://www.conventionalcommits.org/): `type(scope): subject`, lowercase, no trailing period, under 72 characters.

- Types: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `ci`, `chore`, `style`, `revert`.
- A scope is required, and it is one of: `platform`, `tenant`, `brain`, `surface`, `mcp`, `dispatch`, `memory`, `deploy`, `infra`, `brand`, `i18n`, `harness`, `web-ux`, `auth`, `security`, `observability`, `docs`, `release`, `trackers`, `providers`, `permissions`, `inbox`, `fork`, `head`, `design`, `settings`, `tasks`, `escalation`, `multi-user`, `skills`, `integration`, `eval`, `evals`. The list is `commits.scopes` in [.github/workflow.json](.github/workflow.json), and the PR title check refuses any other.

Stage files by name (`git add <path>`), not with `git add -A`.

A pull request follows the [template](.github/PULL_REQUEST_TEMPLATE.md), written in the first person:

1. **What this changes**: one paragraph. The first sentence names the problem, then what is true now, in words a product person understands.
2. **How I verified it**: the command you ran and what it said, not "tests pass". For a visible change, say what you looked at.
3. **Anything a reviewer should look at twice**: the part you are least sure of. Leave it out if there is nothing.
4. **Screenshots**: before and after for a visible change, or one line saying nothing visible changed.

The last line of the body names the tracker card, `Linear: LOR-<number>.`, which is the maintainers' tracker. If you have no card, say so in the pull request and a maintainer will open one and give you the number. The checks of the title and the body run with `python3 .github/kit/bin/pr_lint.py --title "<title>" --body-file <file>`, and they refuse an em or en dash.

A pull request merges with a merge commit once `ci` is green.

## What to leave out

- Personal names, real client names and real addresses in code, prompts, docs and tests. A tenant is a file in a directory outside this repository; the product knows no person.
- Credentials, in any form. A tenant file names a credential, and the value lives on the machine that runs it ([docs/tenants.md](docs/tenants.md)).
- Documentation of how you worked. Docs say what is true now, in the repository's own words.

## License

Contributions are licensed under the [AGPL-3.0](LICENSE), like the rest of Vera, except for files under `apps/librechat`, which keep LibreChat's MIT license ([apps/librechat/LICENSE](apps/librechat/LICENSE)).
