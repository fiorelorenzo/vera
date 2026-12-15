# Workspace: files per person, code in a per-call sandbox

The workspace service gives each person a private file area and lets a voice run commands and
code on it without a coding agent. Decision: `docs/decisions.md`, "A per-person file workspace".
Coding agents keep repositories that need to be written to, and long work.

## Files

- One root per tenant and person. The person comes from the signed identity
  (`x-vera-identity`); no tool argument names a person or a voice.
- The service is `src/services/workspace` (nine `workspace_*` MCP tools on loopback, audience `workspace`, port 8330, `WORKSPACE_DIR`, `WORKSPACE_QUOTA_BYTES`). The signed identity carries an optional `voice` claim; a voice's call (audience `workspace`) must carry it, and a call without it is refused. The person's view of every folder (paths start with the voice's name) is a separate audience, `workspace-files`, that only the head's Files page signs; a missing voice never widens a call to it. Quota counts live files; the trash is purged after 30 days.
- One folder per voice inside the root. The voice also comes from the signed identity. A voice's
  file tools, its sandbox runs and its sandbox home see only that voice's folder.
- The Files page acts as the person: it shows every folder and moves files between them. That
  is how bytes pass from one voice to another.
- Tools: list, read, write, edit, move, delete, search and stat, text and capped binary, and `workspace_run` (below). A path
  that leaves the root (symlinks included) and a write past the quota are refused.
- Deleting or overwriting a file moves it to a trash the person restores from.
- Approval: `workspace_delete` is the write tool of the `workspace` server entry (`writeTools: [delete]`, the head strips the server name), so it asks the person
  for a card; the other writes do not, since the folder is the voice's own and the trash undoes them. `workspace_run` asks for nothing either, for the same reason; a tenant that wants a
  card for every run lists `run` in the server's `writeTools` (or `approval.ask`), and `WORKSPACE_OPTIONAL_WRITE_TOOLS` in `src/tenant/tenant.mjs` is where that name is declared.

## Install

- `features.workspace` turns it on; it needs a `workspace` server on `http://127.0.0.1:<port>/mcp` (the scaffold uses 8330),
  header auth on the credential `WORKSPACE_API_KEY` and the healthcheck tool `workspace_list`. It is a compose service
  (`vera-workspace`, loopback only, no published port) and the `full` preset turns it on.
- Runs add the `docker-guard-sandbox` compose service (same profile, the only Docker this service may call), `VERA_SANDBOX_IMAGE` and `VERA_WORKSPACE_HOST_DIR` in both containers'
  environment, and a `timeout` on the `workspace` server entry longer than a run may last (the scaffold writes 360000 for the default five minutes; `veractl doctor` warns when
  `workspace.jobs.timeoutSeconds` plus 30 seconds is more than the entry's timeout). `doctor` also expects both containers to be running.
- The files are the data directory's `workspace/` folder (`VERA_DATA`), mounted into the container, carried by
  `veractl backup` as the `workspace` tree and put back by `restore`.
- Every call from the head carries the signed identity (`x-vera-identity`, audience `workspace`) with the `voice` claim: the
  head maps the agent whose tool makes the call to its voice (`TENANT_VOICE_AGENTS`) and signs it, so no tool
  argument can name a voice. `doctor` makes a real `workspace_list` call as the first voice that mounts the server.

## Running code

`workspace_run` takes `runtime` (`python`, `node` or `shell`), `code` (the script, or for `shell` the command line, up to 100 KiB) and an optional `timeoutSeconds`. It is audience `workspace`
with the signed `voice` claim, like every voice tool: the Files page runs nothing, and no argument names a person, a voice, an image or a mount.

- **One container per call**, from the sandbox image (Python with `uv`, Node with npm and pnpm, a compiler toolchain, `git`, `curl`, `jq`, `pandoc`, `ffmpeg`, poppler and fonts),
  started through the sandbox guard (`docker-guard-sandbox`, `DOCKER_GUARD_MODE=sandbox`), never the daemon's own socket. The service builds the create body in
  `src/services/workspace/sandbox-shape.mjs` and the guard judges the same shape (`checkSandboxCreate`): uid 1000, no capability, `no-new-privileges`, Docker's own seccomp
  profile, a read-only root with a 512 MiB `/tmp`, an init process, no network, `python3 -c`, `node -e` or `bash -c` as the command, a fixed environment, and exactly two mounts. A body with any other key, set or empty (a `Mounts`, a `MaskedPaths: []`), is refused.
- **The image** is `sandbox.image` of the tenant file, else the release's (`vera-sandbox`, or `vera-sandbox-chrome` with `sandbox.chrome`), named in `compose.env` as `VERA_SANDBOX_IMAGE`
  by every render. A release that names none leaves it empty: the guard still starts and allows no run, and the tool says so.
- **Mounts.** The calling voice's folder, read-write, at `/work` (the working directory), and the person's home for that voice at `/home/sandbox`
  (`people/u-<id>/home/<voice>` of the workspace directory, carried by the backup with the rest). The guard allows a folder and a home of one person and one voice and nothing else, so
  one voice never reaches another's folder or home. The daemon names a bind's source on the host, so the service is told where the workspace directory is there
  (`VERA_WORKSPACE_HOST_DIR`).
- **The trash.** The folder is snapshotted before the run (a file up to 32 MiB is copied, read through a handle opened with O_NOFOLLOW; a larger one is hard-linked) and compared with it after.
  What the run deleted or rewrote has its earlier version moved to the person's trash, the same one `workspace_delete` and an overwrite fill, so the Files page restores it; a deleted
  folder is one item. A larger file rewritten in place has no earlier version (a hard link shares the bytes): the answer lists it under `rewrittenInPlaceWithoutBackup`. Symlinks the code
  makes are never followed or kept. A snapshot the service did not live to settle is kept as long as the trash.
- **The voice's files are closed while it runs.** Code in a container can swap a folder for a symlink at any moment, so every file tool that names a voice's folder (and the person's view of
  it on the Files page) answers `409: a run of this voice is in progress` until the run is settled; the person's search passes over it, and the voice's other tools and other voices are not affected.
  A snapshot the service could not settle is kept (its path is logged) instead of removed, and the voice is opened again.
- **A container that will not go.** Removal is tried four times in the call. If the daemon still refuses, the call fails and the voice's lock, the person's slot and the memory stay held, so the
  voice's files and next run stay closed, until a later try (every 30 seconds) removes it; the run is settled then. Nothing is snapshotted over a container that may still be writing.
- **The disk is watched.** While a run goes the person's files and the voice's home are measured every few seconds (a slow tree less often) and the run is killed when the files pass the
  quota or the home passes its limit: the answer says `stoppedBecause`. A run can write for up to one interval past a limit.
- **The home** persists between calls, per person and voice. `pip install` goes to `~/.local/pypkgs` (`PIP_TARGET`, found through `PYTHONPATH`: the image's virtual environment has no
  user site) and `npm install -g` to `~/.local` (found through `NODE_PATH`), so what one call installs the next finds. Over its limit the next run clears `~/.cache` first, and is refused if that is not enough.
- **Nothing is left running.** The call waits for the container (the time limit is `timeoutSeconds`, at most the tenant's), kills it when the time is up, reads the log and removes the
  container whatever happened, so a server the code started answers during the call and is gone after. A service that stops removes its running containers, and one that starts removes the
  labelled leftovers of one that died (the guard allows exactly that one list).
- **The answer** is `exitCode` (137 after a kill, with a `hint` when it was not the time limit: the memory limit), `timedOut`, the last 64 KiB of `stdout` and of `stderr` with the byte counts
  and `outputTruncated`, `durationMs`, and `files`: what the run created, changed and deleted (100 paths of each, with counts), the trash items made (`path`, `id`, `kind`), and the
  person's use of the quota.
- **Network: none.** A run has no network at all (`NetworkMode: none`, the only value the guard allows): the public internet through the egress proxy (LOR-1206) is not wired in, so an install
  can only use what the image, the home and the folder hold (a wheel or a tarball in the folder, a cache). Loopback works, so a server the code starts can be queried in the same call.
- **Caps**, the tenant's `workspace.jobs`, each raisable by an administrator up to a ceiling the schema holds, and enforced by the guard (a body past them is refused) and the service:

  | Key | Cap | Default | Ceiling |
  |---|---|---|---|
  | `cpus` | CPU per run | 2 | 4 |
  | `memoryMb` | Memory per run (no swap) | 2048 | 8192 |
  | `timeoutSeconds` | Time per run | 300 | 1800 |
  | `outputMb` | Output per run (the log's size) | 500 | 2048 |
  | `homeMb` | Home per person and voice | 5120 | 51200 |
  | `concurrentPerPerson` | Runs at once per person | 2 | 8 |
  | `totalMemoryMb` | Memory for all runs | 4096 | 32768 |

  Files per person are the service's own quota (`WORKSPACE_QUOTA_BYTES`, 5 GiB): a run is refused for a person at it, and the answer shows the use after the run. One voice runs one call
  at a time (two would snapshot each other's changes). A run that would pass the person's or the machine's caps is refused at once, not queued. The quota and the home limit are checked before a
  run and by the watchdog during it, and the quota is reported after it. Files the service writes in a folder (`.ws-*` temporary names) are not listed or snapshotted, and a file rewritten in place with
  the same size and modification time looks unchanged to the comparison.
- **No keys.** A run holds no credential: nothing of the machine's, and no key chosen for the call. Emptying a home is a run that deletes its files.
- Repo tasks (clone, run a test, build a PDF) are for public or read-only granted repos. A task that writes to a repo or opens a pull request is an assignment.

## Handing a file to another tool

A tool argument can be `{ "workspace_path": "<path in the voice's folder>" }`. For a server that
declares it (`servers[].fileRefs`, tool and argument pairs), the head replaces it with the file's
bytes right before the call leaves, read as the person from the calling voice's folder, so a file
reaches Drive, a mail or a page without passing through the model.

## Boundaries

- Sandbox code never drives a logged-in browser profile. Browser work stays in the gated browser
  mount; bytes cross between browser and sandbox through the workspace.
- LibreChat's own `execute_code` and `bash_tool` stay unequipped for voices, and its Code API is
  not used.
- Docker, SSH and the Mac belong to the secrets project (`docs/servers/secrets-broker.md`), not
  to this service.
