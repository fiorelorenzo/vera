# workspace

A private file workspace for each person, kept apart per person and per installation, that the chat voice reads, writes and organises and runs
short sandboxed jobs on, with no coding agent in between (LOR-999, LOR-1007). A standalone service on `127.0.0.1:8336`
(`WORKSPACE_PORT` or `--port`) with an HTTP API and an MCP endpoint over one store, built on the artifacts service's template (`docs/servers/artifacts.md`):
loopback, one bearer, the signed identity, one writer. The head's Files page and the `chat` voice are its only clients.

The owner's rows of 2026-12-01 in `docs/design/DECISIONS.md` ("A file workspace per person", "Where a person's files live and what a sandbox job may do",
and the technical rows that follow them) decide that it exists and what a person sees. This file is what an implementer reads for the rest. It reverses
LOR-530 of 2026-10-05 ("no sandboxed shell or file workspace for now") and the "not built" clause of `docs/design/analysis-tool-files.md` (option C there, with
the per-user scoping that analysis said it would be refused without). Status: designed here; the one piece already in the code is the jobs mode of
`docker-guard` (`packages/install/docker-guard.mjs`, "A job", below).

> Proposed defaults, awaiting the owner's confirmation in LOR-1093. What this file sets for the workspace, its boundary and its jobs is not yet settled.

**Not here.** The host's own filesystem. A voice never gets a path of the box, a home directory or a mount of it: isolation between people and between tenants is only possible
inside a root the service confines, and the product's boundary has always been a mount, not a prompt (`AGENTS.md`). Repository work and anything long stay with the coding
agents (`docs/servers/dispatch.md`); a worker does not mount the workspace and the box's own tools (omp, Claude Code, a command line) have no key to it.

## Wiring

`features.workspace` (default off) renders the service for the install's profile. The tenant file refuses to load with the flag on and no `WORKSPACE_API_KEY` credential, no `workspace` server
entry (`http://127.0.0.1:<port>/mcp`, header auth on `WORKSPACE_API_KEY`, healthcheck `list_files`, `chatMenu: false`, the same entry shape as `artifacts`) or an entry whose
`writeTools` lacks `replace_file` or `delete_path`: they destroy what the person has, so they need the approval card (below).

```yaml
features:
  workspace: true
credentials:
  WORKSPACE_API_KEY: workspace.token
servers:
  - name: workspace
    transport: { kind: streamable-http, url: http://127.0.0.1:8336/mcp }
    auth: { kind: header, header: Authorization, ref: WORKSPACE_API_KEY, scheme: Bearer }
    healthcheck: { tool: list_files, args: {} }
    chatMenu: false
    writeTools: [replace_file, delete_path]
workspace:               # all optional
  quotaMb: 2048          # a person's files
  maxFileMb: 50
  maxEntries: 20000
  jobs: { enabled: true, timeoutSeconds: 120, memoryMb: 1024, cpus: 1 }
```

- **Who reaches it.** `identityServers` in `packages/core/access-export.mjs` gains `workspace: "workspace"`: the head signs the person into every call of the mount (`x-assistant-identity`,
  audience `workspace`) and into the Files page's own calls, and the service verifies it with `serviceAccess({ aud: "workspace" })` (`createAuthorizer`). `SERVICE_GATES` in
  `packages/core/service-servers.mjs` gains `workspace: { section: "files" }`, so the `files` section (already one of `SECTIONS`) decides who sees the page and who is given the
  tools; the tenant file's `deny` and `keep` narrow them per voice as for any server. A voice mounts it with `servers: [..., workspace]`; keep the tools deferred behind `tool_search`
  except `list_files` and `read_file`.
- **No operator key, no unstamped record.** The artifacts service lets the box's own tools act as the owner (`ARTIFACTS_OPERATOR_KEY`) and treats a record with no `userId` as the owner's.
  Neither exists here: a request with no identity, a forged one, one minted for another service, or an identity whose user id is not a safe directory name (below) is a 401 and nothing is
  read, and no file is ever "nobody's".
- **Where it runs.** A `workspace` service of the services image like `artifacts`: uid 1000, a read-only root, a tmpfs `/tmp`, no capability, no privilege gain, the
  tenant and its own credential copy read-only. Its state is two host directories mounted at their own paths, `<state>/workspaces` and `<state>/jobs` (the same path inside and outside, so the
  directories a job container is given, which the daemon resolves on the host, are ones the service sees too). It reaches Docker only through `docker-guard`'s jobs mode, on a socket of its own
  (`DOCKER_GUARD_MODE=jobs`, one more guard container with `ASSISTANT_JOB_IMAGE`, `ASSISTANT_WORKSPACES_ROOT`, `ASSISTANT_JOBS_ROOT`): it cannot start a coding agent's container and
  `dispatch` cannot start a job. A person's directory is mounted into no other service.
- **The head never mounts the root.** Unlike artifacts, which the head reads from a read-only mount, every read and write of the Files page goes through this service's API as the person: the
  confinement below lives in one place, and a mount in the head would be a second implementation of it. The service is the only writer.

`assistant doctor` shows the container, a real `list_files` call as the owner, the mode and ownership of the root (below), and whether jobs are available (the job image is present) and says which piece is missing.

## Layout and what is kept about a file

```
<state>/workspaces/<tenant>/<person>/        the person's tree, nothing else, 0700, the service's uid
<state>/workspace-index/<tenant>/<person>.json   who made each entry and when (below), outside the tree
<state>/workspace-tmp/<tenant>/              staging for a write, on the same filesystem
<state>/jobs/<tenant>/<job>/{job,out}        one job's script and output, removed when it is committed or after an hour
<state>/jobs/<tenant>/records/<job>.json     the outcome and log of a job, kept 24 hours
```

- **`<person>` is the head's user id** (24 hex digits today) and must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`: no dot segment, no separator, no colon. The same pattern is in the guard, which
  refuses any other directory name. `<tenant>` is the tenant the service is started for; a second tenant has its own service and its own directories, so the path never needs to be told
  apart by a value in a request.
- **The index** holds, per path, `{ by: "person" | "voice:<voice id>", at, jobId? }`: the "Creato da" column of the Files page and what a card says. The tree is the source of truth and
  the index is advisory: an entry the index does not know is shown as made by the person, and a path that disappears from the tree is dropped from the index at the next write. It is outside the
  tree so that a job, which sees the tree, cannot read or forge it.
- **Hidden names are refused**, so nothing dot-prefixed (`.git`, `.ssh`, `.env`) ever lives in a workspace and a future internal name can never collide with a person's.

## Tools

The server advertises these names; the head adds `_mcp_workspace` when it builds an approval key. A path is relative to the person's root (`Dati/vendite-2026.csv`).

| Tool | Does | Write? |
| --- | --- | --- |
| `list_files` | `path` (default the root), `recursive`, `limit` (default 200, at most 500): entries with name, path, type, size, modified time and `by`, sorted, with the total | no |
| `stat_file` | `path`: type, size, modified, created, `by`, media type from the extension | no |
| `read_file` | `path`, `offset`, `limit`: UTF-8 text in a window of at most 256 KiB (default 64 KiB), framed as data, never instructions. A png, jpeg, gif or webp up to 5 MiB comes back as an image. Another binary answers `binary` with its size and type and points at `run_job`: PDF, Office and archive files are read with pandoc, `pdftotext` or a script, not by this tool | no |
| `search_files` | `query`, `path`, `content` (also scan text files up to 1 MiB), `limit` (50): a plain case-insensitive scan, not an index (the `pages` rule) | no |
| `job_status`, `job_log` | `jobId`: the outcome, and the log (`full` up to 64 KiB) | no |
| `write_file` | `path`, `content` (text, at most 1 MiB): **creates** a file and its missing folders. An existing path answers `exists` and names `replace_file` | yes, not asked |
| `append_file` | `path`, `content`: adds to the end of a file, or creates it. It cannot lose anything | yes, not asked |
| `make_folder` | `path` | yes, not asked |
| `move_path`, `copy_path` | `from`, `to`: a file or a folder; **never over an existing path** (`exists`), never into itself | yes, not asked |
| `save_to_workspace` | `file` (a file of this conversation, below), `path`: copies it in, at most 25 MiB, create only | yes, not asked |
| `run_job` | `language` (`python` or `shell`), `script` (at most 64 KiB), `args`, `timeoutSeconds`: runs it in the sandbox ("A job"); no approval | yes, not asked |
| `replace_file` | `path`, and one source: `content`, `from_path` (another file of the workspace) or `from_job` with `from_path` (a file a job produced): **overwrites** | yes, **asked** |
| `delete_path` | `path`, `recursive` (a folder with content needs it): deletes for good | yes, **asked** |

The owner's rule is that a job and a plain write run without a card and that deleting or overwriting asks (`DECISIONS.md`). The gate sees tool names, never arguments
(`docs/write-approval-gate.md`, "browser"), so "ask only when the file exists" cannot be written as a rule on `write_file`. The tools are split instead: a tool that cannot destroy anything never asks,
and the two that can are `writeTools`, hence `ask`, hence receipted and in the ledger like every gated write. There is no tool that edits a file in place: changing a file's content is
`replace_file`, and the model that wants to keep the old one writes a new name. `replace_file` and `delete_path` are the card's facts: the path, and for a folder that it is
recursive, drawn from the arguments alone.

A tool's result may carry `structuredContent` (kept by the head up to 16 KiB, `docs/fork.md`, "Coding agents in their conversation"), which draws the file card (`{ kind: "workspace_file",
path, size, type, by }`, with Apri and Scarica) and the job card (`{ kind: "workspace_job", ... }`). A card carries a path and never bytes, and its buttons call the person's own routes, which
check the path under the person's root again. Only this server's results can draw them: a model's prose cannot.

## Path confinement

Every operation takes a path, and a path is hostile input: the voice writes it from a page or a mail, and a job names files of its own. One module resolves every path, and no code outside it
builds a path under the root.

1. **Lexical check, before the filesystem is touched.** Decode once (the HTTP boundary decodes; nothing decodes again), normalise to NFC, then refuse: an empty string, an absolute path, a
   backslash, a NUL or any control character, a segment that is `.` or `..`, an empty segment (`a//b`), a segment that starts with `.`, a segment over 255 bytes, a path over 1024 bytes or
   deeper than 16 segments. No cleverness: a refused path is a 400 and is never repaired into an allowed one.
2. **Resolved beneath the root, one component at a time.** The service starts from the person's directory, which it `lstat`s at every request (a real directory, not a link, owned by the
   service, mode 0700), and walks the path: each existing component is `lstat`ed and must be a real directory (not a symbolic link, not a mount point); the last one is `lstat`ed too. A
   parent that does not exist is created by the service with `mkdir`, never with a path that has already been joined. The resolved real path must still start with the person's real directory
   plus a separator. A file is opened with `O_NOFOLLOW`, then `fstat`ed: it must be a regular file with one link, the same device and inode `lstat` reported.
3. **The service creates nothing but regular files and directories.** No tool, upload or job output makes a symbolic link, a hard link, a device, a socket or a pipe, so there is no link inside a
   tree to follow. The same module refuses one that is found (a tree restored from a backup that held one, a file put there by hand): it is listed as unreadable, never followed or served.
4. **A new file is written to the staging directory and linked into place.** The bytes go to a file the service created with `O_EXCL` in `<state>/workspace-tmp/<tenant>/` (the same filesystem), and
   `link(2)` to the final name fails with `EEXIST` if anything is there: create-only is atomic, never a check followed by a write. The staging file is then unlinked. An overwrite (`replace_file`)
   is the one `rename(2)`, of a staged file over a regular file the module just checked.
5. **The tree is written by the service alone.** Not by a job (a job's `/work` is read-only and it writes a directory outside the tree, "A job"), not by the head, not by a coding agent. Requests of
   one person are serialised by a lock per person, so a check and the write it guards cannot be separated by another request. This is what makes steps 1 to 4 enough: nothing concurrently renames a
   directory for a link, because nothing else is allowed to write there.
6. **The service is the only container that mounts the root read-write.** The boundary is between voices and people of the product; no other service and no job writes the tree.

The service refuses to start, and `doctor` says so, when `<state>/workspaces/<tenant>` is a link, is not owned by its uid, or is readable by others.

## Quotas and caps

| What | Cap | When it is hit |
| --- | --- | --- |
| a person's files | 2 GiB (`workspace.quotaMb`) | 413 `quota` with the usage, nothing is written |
| one file | 50 MiB (`workspace.maxFileMb`), 1 MiB through `write_file`, 25 MiB through `save_to_workspace` | 413 |
| entries in a person's tree | 20,000 | 413 `quota` |
| depth, name, path | 16 segments, 255 bytes, 1024 bytes | 400 |
| a listing, a search | 500 entries, 50 hits | cut, with the total said |
| free space of the filesystem | 5 GiB | a write answers `storage_full` before it starts; `doctor` warns earlier |

Usage is a tally kept per person under the lock and recounted by a scan at start and after a job's commit, so a crash cannot leave it wrong for long. A streamed upload counts its bytes as
they arrive and stops at the cap. One person filling theirs never refuses another's write (the `pages` rule).

## How it links to uploads, artifacts and other tools

Three stores stay three stores. A file in the head's own store (an upload, a file a tool brought back by link: `docs/fork.md`, "A file a tool hands back by link") is a message attachment with a
database record; an artifact is a page that carries a decision and expires; the workspace is a tree the person works in. Merging them would put the confinement above inside the head, and an
attachment would silently grow a quota. Instead each crossing is a copy, made on request:

- **Into the workspace.** The Files page's upload goes straight to `POST /files` (multipart, streamed, the caps above). The voice's `save_to_workspace` takes `file: { file_id }` of a file of
  this conversation, which the head replaces with the bytes before the call leaves it, by the same resolver and the same ownership rule as `{file_id}` in a mail's attachments
  (`docs/fork.md`, "A file of the conversation sent by a tool": the person's own file, of this conversation, nothing else). The tenant declares which servers' tools take such a
  reference (`servers[].fileRefs`, the way `fileLinks` is declared).
- **Out of the workspace, into another tool.** `{ workspace_path: "Dati/x.csv" }` in the arguments of a tool whose server declared it (`attachments` of the mail tools, `files` of
  `publish_artifact`) is replaced at the head, right before the call leaves, by the file's bytes read through this service as the person, at most 25 MiB together. The tool's own gate
  decides whether it asks, and a mail's card names the file by name and size (the preview already does for `{file_id}`): a private file leaves only behind the send's own yes.
  An unknown path, one that is not a regular file, or one over the cap refuses the call with an error the model reads; nothing is sent without the file.
- **Artifacts.** `publish_artifact` stays HTML plus the files it references; a workspace image goes into a page by the reference above. No tool copies an artifact into the workspace; the person
  downloads it. Closing or expiring an artifact never touches a workspace file, and deleting a workspace file never changes a published artifact (it holds its own copy).
- **The Files page and the file card.** The head reads and writes through `/api/workspace/...`, which calls this service as the person. A download is streamed with
  `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`. A preview is limited to what cannot run: text (served as `text/plain`, including HTML, SVG, XML and scripts, which are
  never rendered in the app's origin), png, jpeg, gif and webp, and PDF in a sandboxed frame with `Content-Security-Policy: sandbox; default-src 'none'`. A file a job or a mail
  wrote is hostile until proven otherwise.
- **Memory and the ledger.** The workspace's content is not memory and is never written to it. The ledger records `replace_file` and `delete_path` decisions as for any gated tool.

## A job (LOR-1007)

> Proposed defaults, awaiting the owner's confirmation in LOR-1093.

The owner's answers: a job runs inside the sandbox with no approval, deleting or overwriting asks, and a job never reaches the network (`DECISIONS.md`). The shape that follows:

- **A container per job, not per person.** Started for one `run_job`, removed when it ends (`AutoRemove`), holding no state: a job cannot read what an earlier one left in memory or in `/tmp`, nothing
  accumulates, and there is no lifecycle to supervise or garbage-collect for a person who is away. A container per person would keep a process the person did not ask for, make `/tmp` and the
  environment shared between jobs, and need an idle sweep. The price is a start of about a second, which a job of seconds to minutes does not feel.
- **The image.** `assistant-job`, built and published with each release like the services and worker images (`docs/install.md`, "Updating"), Debian trixie, no compiler and no package manager reachable
  (the root is read-only and there is no network to install from): Python 3 with numpy, pandas, scipy, matplotlib, openpyxl, XlsxWriter, python-docx, python-pptx, pypdf, pdfplumber, Pillow, lxml,
  Beautiful Soup, PyYAML and tabulate, pinned by hash in one lock file; `pandoc`, `ffmpeg`, poppler's `pdftotext` and `pdftoppm`, `jq`, `sqlite3` and DejaVu fonts for charts. No office suite
  (LibreOffice is about 700 MB), no browser, no `curl` or `git`. A library that is not in it cannot be added by the model; the image is what the owner updates.
- **What it is given.** Exactly three directories, the shape `docker-guard` enforces: `/work`, the person's whole tree **read-only** (the one directory of `<state>/workspaces/<tenant>/` named by the
  caller); `/out`, an empty directory of the job's own, read-write; `/job`, the staged script (`main.py` or `main.sh`), read-only. The working directory is `/work`, `HOME` and `/tmp` are a tmpfs, and
  the environment is `WORK=/work`, `OUT=/out`, `HOME=/tmp`, `LANG`, `TZ`, `MPLBACKEND=Agg` and `PYTHONDONTWRITEBYTECODE=1`, and nothing of the installation's. The model is told in the tool
  description to read from `/work` and write results under `/out` with the paths they should have in the workspace.
- **The job never writes the live tree.** That is how "overwriting asks" holds for something that writes files by running code: the tree is read-only inside the job, and when the job has
  succeeded the service commits `/out` itself, under the person's lock. It copies bytes through its own create-only writer; it never moves a job-made inode into the tree. It refuses the whole commit
  (the job is `failed: unsafe_output`, nothing is committed) for anything but regular files and directories with one link, a name or depth the path rules refuse, more than 50 files, more
  than 50 MiB in a file or 100 MiB together, or a total that would pass the person's quota. A path that already exists is **kept as a copy** under the next free name (`riepilogo-mensile (2).xlsx`) and the
  result says which; putting a result over the original is `replace_file` with `from_job`, which asks. A job that fails, times out or is killed commits nothing, and the original files are
  untouched.
- **No network, at all.** `NetworkMode: none`: no interface but the loopback, no DNS, no proxy, no socket of the installation (the agents' sockets are not mounted). There is no mode that turns it on, no
  approval that does, and no package install: the guard refuses any other `NetworkMode`. The owner can open it later, as the sheet says, by a decision of its own and a new guard mode.
- **Caps** (the service's defaults, the guard's ceilings above them, so a bug in the service cannot ask for more than the ceiling): CPU 1 (guard at most 2); memory 1 GiB, no swap (at most 2 GiB); 256
  processes (at most 512); a `/tmp` of 256 MiB (at most 512 MiB), `noexec`; wall time 120 seconds by default and 600 at most, enforced by the service with `kill` and reported as
  `timed_out`; a log read to 1 MiB, shown as its last 4 KiB on the card and kept at 64 KiB for `job_log`, 24 hours; output as above; **one running job per person and two per installation**, a
  third `run_job` answering `busy` at once instead of queueing behind a model's loop. A job that needs more is a coding agent's job.
- **Output size while it runs.** `/out` is a directory of the host, not a tmpfs, so the service measures it every second and kills the job over 100 MiB. A job can write for up to a second beyond
  the cap before the kill, bounded by the disk's speed, and the free-space floor above covers that margin. This is a limit, not a boundary: nothing it writes can leave `/out`.
- **Approval.** None for `run_job`: the sandbox can touch only the person's own files read-only, so the only damage left is a lost file, which is `replace_file` and `delete_path` (asked). A job that
  reads a private file and has no network has nowhere to send it, and what it prints reaches the model (and the person) as data, as `read_file` does.
- **What a hostile script can do.** Burn its caps, fill `/out` (refused at the commit), print text meant to steer the model (the log is data, framed and cut), crash. It cannot see another person's
  files, the installation, a credential, a service or the network, and it cannot change a file the person has.

**The guard** (`DOCKER_GUARD_MODE=jobs`, `packages/install/docker-guard.mjs`, `checkJobCreate`, its fixture `docker-guard.jobs.fixture.json` is the body the real docker CLI sends and
`docker-guard-jobs.test.mjs` replays it and every widening): the job image and no other, `User 1000:1000`, exactly the label `com.assistant.job=true`, a name `assistant-job-<tenant>--<12 hex>`, `NetworkMode
none` and no endpoint, every capability dropped, `no-new-privileges` as the only security option (Docker's own seccomp profile: not the agents' profile, which allows user namespaces), a read-only
root, one tmpfs `/tmp` with a size, `Init`, `AutoRemove`, no stdin or terminal, no device, port, DNS, host namespace, volume or mount, bounded memory with no swap, CPU and processes, the working
directory `/work`, a fixed set of environment names, a command that is `python3 /job/main.py` or `bash /job/main.sh` with at most 15 arguments, and exactly three binds: `<workspaces root>/<tenant>/<person>:/work:ro`,
`<jobs root>/<tenant>/<job>/out:/out` and `<jobs root>/<tenant>/<job>/job:/job:ro`, where `<job>` is the container's own name's and `<person>` matches the pattern above. The two roots
may not hold one another, so an output directory is never inside a person's files. Whose directory is mounted is the service's choice (the person on the signed identity) and not
the guard's to know: a compromised service could mount another person's tree read-only into a job, but it can already read every tree, which is why the service is the one place that has the
confinement tests and holds the key. The guard still fixes that a job can never mount two people's trees, write a tree, or reach anything else.

## Threat model

| Threat | What stops it | What does not |
| --- | --- | --- |
| A person reads or writes another person's files | The person is only the signed identity's user id, never an argument or a body; the root is `<tenant>/<person>` built from it after the id is checked against the directory-name pattern; every path is resolved beneath it; the Files page and the tools call as the person; jobs are given one directory | A compromised service process (it holds every tree) |
| A person or a voice of another tenant | A service and directories per tenant; the guard's binds name the tenant; the head's identity key is the tenant's | Two tenants sharing one service, which this design does not allow |
| A path leaves the root | The lexical rules, the component walk, `O_NOFOLLOW`, no link ever created, create-only `link(2)`, the tree written by the service alone | A compromise of the service itself, which holds every tree (above) |
| The host's filesystem is read through the workspace | No tool takes a host path; `read_file` reads the resolved file only | Nothing: there is no such path to widen |
| A hostile file steers the voice (prompt injection from a page, a mail or a job's log that was written into the workspace and read in a later turn) | Content is framed as data, listings show who made each file, the voice can write and run only inside the sandbox, anything that leaves goes through another server's own gate, overwrite and delete ask | The workspace is a place where an injected note can persist across turns, as pages and memory are; the person sees `by: voice` and the card of every write |
| A job reaches the network or the installation | `NetworkMode none`, no mount but three, no capability, no socket, a guard that refuses anything else | A kernel or runtime escape from an unprivileged container with Docker's default profile: the same residual risk as the browser and agent containers |
| A job destroys the person's files | The tree is read-only inside it; the commit is create-only and keeps a collision as a copy; replace and delete ask | A model that asks for a replace and a person who approves it |
| A job or a write exhausts the disk, memory or processes | Quotas, caps, the per-person and per-installation concurrency, the output watch, the free-space floor | A burst of up to a second of writing above the output cap |
| A file served to the browser runs script in the app | `attachment` downloads, `nosniff`, text served as `text/plain`, previews only of inert types, a sandboxed frame with no script and a `default-src 'none'` policy | An old browser that ignores `nosniff`: the download path is still an attachment |
| An archive bomb or a symlink in an upload or a job's output | The service extracts nothing; the commit refuses non-regular entries and counts every byte against the caps | A job that writes a bomb inside its caps, which costs its cap and no more |
| Files outlive their person | A person's directory is the operator's to remove, with its index entry; this design adds no route that deletes a person's tree | A removed account leaves its tree until the operator deletes it |

## What stays out

- **No sharing.** A workspace is private. There is no share, no public link and no reader role (artifacts have them; a file that has to be shared is published as one, or sent by a tool behind its gate).
- **No coding agent, no repository, no host path, no network for a job, no package install, no in-place edit tool.**
- **The backup** (`docs/install.md`, "Backup and restore") carries the services' state, so it carries the workspaces: the copy's size grows with them, up to the quota for each person. `jobs/` is scratch
  and is skipped. A restore puts the trees back and the module's checks above run again on them.
- **Retention.** Files never expire. Only the job records (24 hours) and leftover job directories (an hour, swept hourly with the staging directory's leftovers) do.

## What the implementation owes (tests)

`node --test` in the package, no network and no Docker (the container half is `docker-guard-jobs.test.mjs`, already there):

- every refused path form of "Path confinement", step 1, each refused, and none repaired into an allowed one;
- a symbolic link planted in a person's directory (as a directory component, as the last component, as the root itself) is never followed by a read, a write, a list or a move, and a hard link is refused;
- a request that names another person (a `userId` or a `path` of `../<other>/x`) is answered as the caller or refused; another person's file is "not found";
- create-only: `write_file`, `move_path`, `copy_path` and the job commit on an existing path write nothing, and two writers racing on the same new path produce one file;
- an over-quota write, an over-size upload and a commit that passes the quota each leave the tree as it was;
- a job commit with a symlink, a device, a hard link, a name with `..` or a dot prefix, 51 files or an oversized file commits nothing;
- a collision is saved as the next free copy name and reported, never over the original; `replace_file` with `from_job` is in `writeTools`, and so is `delete_path`;
- the identity: no header, a forged one, one for audience `artifacts`, a user id that is not a directory name: 401 and nothing read;
- the head's preview route never serves HTML or SVG as a document, and always sets `nosniff`.
