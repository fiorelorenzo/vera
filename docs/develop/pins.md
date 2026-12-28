# Pins

Everything the product installs or pulls from outside this repository is pinned to an exact version and to the checksum or digest of what that version is, so a build fails on bytes that are not the ones that were read, and a moved tag changes nothing. `deploy/pins/manifest.json` is the one list, and a test (`deploy/pins/manifest.test.mjs`) fails when a file pins a digest or a Dockerfile `ARG` that no tool of the manifest records.

| Pinned | Where | Pinned to |
| --- | --- | --- |
| the Docker CLI, Compose and Buildx plugins | `deploy/install/Dockerfile` (services image) | version and the sha256 of the download, per architecture |
| pnpm | `package.json`, `deploy/install/Dockerfile` | version and the registry's integrity value, held to the 9 line |
| the base images, Caddy, the Docker-in-Docker image of the proofs | `Dockerfile`s, `compose.yml`, `src/install/render-compose.mjs`, `src/install/service-spec.mjs`, `tools/proofs/isolation-image.mjs` | the tag, and the digest of its manifest list |
| Hindsight, OpenWA, the Google Workspace server, the subscription proxy | `compose.yml` and the constants beside it (`src/install/render-compose.mjs`, `src/tenant/hosted-servers.mjs`, `src/providers/subscription-proxy.mjs`, `src/services/memory-gate/hindsight-compose.mjs`) | version and digest of the manifest list |
| telegram-mcp | `compose.yml`, `src/tenant/hosted-servers.mjs` | version and the commit of its tag (upstream publishes no image; Compose builds from the commit) |
| MongoDB, Meilisearch | `compose.yml` | version alone, held to the 8.0 line and the 1.35 patches |
| Chrome (Chrome for Testing) | `deploy/browser-container/Dockerfile` | version and the sha256 of the archive; the browser image's tag names it |
| chrome-devtools-mcp | `deploy/browser-container` | exact version; the lockfile pins the tree |
| NOCA's desktop controller | `deploy/desktop-container/Dockerfile` | version, the commit of its tag and the sha256 of that commit's archive; the desktop image's tag names the version. Its Python dependencies are locked by hash in `requirements.lock` |
| the model double (`@copilotkit/aimock`) | `package.json`, `pnpm-lock.yaml` | exact version |
| the MCP conformance suite the nightly runs | `deploy/ci/mcp-conformance` | exact version; the lockfile pins the tree, each package by its integrity value |
| gitleaks | `.github/workflows/ci.yml` | version and the sha256 of the tarball |
| omp, the harness of a delegated run | `runner/omp-pin.json`, `deploy/runner/Dockerfile` | version and the sha256 of each platform's binary, from the release's signed checksum list |

Not in the manifest: the Debian packages of the base images, the actions a workflow `uses`, the dependency tree of `apps/librechat` (its own lockfile) and `apps/librechat` itself, and the Node version of `.nvmrc`. LibreChat comes in by merge with history, never by replacing a value ([fork.md](fork.md)).

**The manifest.** One entry per tool; nothing in the code names one. `sites` are the places it is pinned: a file and a regular expression whose named groups (`version`, `digest`, `sha256`, `commit`, ...) are the values, read and rewritten at every place they occur. `source` says where the newest release is found (a GitHub release or tag, npm, a listing page, a JSON document, Docker Hub's tags, or a floating tag whose digest is the pin), `hashes` the downloads whose sha256 is computed (or, with `checksums`, the names looked up in the release's checksum list once `openssl` has verified its signature as the expected signer's), `image` the registry image whose manifest digest is read; `versionPattern` holds a tool to a line, `post` regenerates a lockfile, `scope` is the Conventional Commits scope of the pull request and `notes` what a reviewer has to do that CI does not. To pin something new, add its entry (`deploy/pins/manifest.mjs` documents every field). A pattern that matches nothing, or two places that disagree about a value, fail loudly.

**Bumping.** Pins are bumped by hand, never on a schedule. When a release is being prepared, run:

```sh
node deploy/pins/bump.mjs --dry-run                           # what is behind; touches nothing
node deploy/pins/bump.mjs --tool <id> --card <card id>        # one pull request per tool, with the local `gh` login
```

`--card` is required outside a dry run (the pull request's last line names it) and `--tool` is repeatable. For each tool it reads the pin on `main`, asks the origin for the newest release and, when that is newer (for a floating tag: when the digest moved), opens one pull request, `chore(<scope>): bump <tool> to <version>`, on the branch `bump/<tool>-<version>`, with the pin, its checksum or digest and its regenerated lockfile in one commit. The body follows the pull request template, says old to new with a link to the changes, says where each value came from, lists the other places that still say the old version and carries the tool's `notes`. Merge it, then release: CI runs on it like on any change, and nothing here updates a running installation.

- A tool whose release is not published yet is skipped until a later run. A release older than the pin is no move.
- An open pull request of the tool is reused: its branch is rebuilt on `main` and force-pushed, never a second one. A branch to which a person added a commit is left exactly as it is.
- A pull request closed without merging for exactly one version is a decision: that version is not proposed again.
- A tool that fails (an origin that cannot be reached, a pattern that no longer matches) makes the command exit non-zero and names it; the others are still done.
- Some bumps are held to a line on purpose: pnpm to 9, MongoDB to 8.0, Meilisearch to 1.35 (a new line is an upgrade with a dump or a backup, by hand).

**A stdio package is a pin of the installation.** A tenant's `stdio` server that runs a package from a registry (`npx -y mcp-discord@1.5.4`) must name an exact version, or the tenant file does not load. It is a pin of this installation, not of the product, so it is not in the manifest and `bump.mjs` does not move it: the tenant file is the one place that names the version. To bump it, change the version in the server's `transport.args` and build the head image again, because the image carries the package:

```sh
node deploy/overlay/build.mjs --tenant <id>      # fetches the pinned `npx` packages into the head's image
node src/cli/bin/veractl.mjs up --tenant <id>
```

`veractl update` does the same build as part of its step 3, so a bump made between two releases reaches the head with the release.
