# Workspace: files per person, code in a per-call sandbox

The workspace service gives each person a private file area and lets a voice run commands and
code on it without a coding agent. Decision: `docs/decisions.md`, "A per-person file workspace".
Coding agents keep repositories that need to be written to, and long work.

## Files

- One root per tenant and person. The person comes from the signed identity
  (`x-vera-identity`); no tool argument names a person or a voice.
- The service is `src/services/workspace` (eight `workspace_*` MCP tools on loopback, audience `workspace`, port 8330, `WORKSPACE_DIR`, `WORKSPACE_QUOTA_BYTES`). The signed identity carries an optional `voice` claim; a voice's call (audience `workspace`) must carry it, and a call without it is refused. The person's view of every folder (paths start with the voice's name) is a separate audience, `workspace-files`, that only the head's Files page signs; a missing voice never widens a call to it. Quota counts live files; the trash is purged after 30 days.
- One folder per voice inside the root. The voice also comes from the signed identity. A voice's
  file tools, its sandbox runs and its sandbox home see only that voice's folder.
- The Files page acts as the person: it shows every folder and moves files between them. That
  is how bytes pass from one voice to another.
- Tools: list, read, write, edit, move, delete, search and stat, text and capped binary. A path
  that leaves the root (symlinks included) and a write past the quota are refused.
- Deleting or overwriting a file moves it to a trash the person restores from.
- Approval: `workspace_delete` is the write tool of the `workspace` server entry (`writeTools: [delete]`, the head strips the server name), so it asks the person
  for a card; the other writes do not, since the folder is the voice's own and the trash undoes them.

## Install

- `features.workspace` turns it on; it needs a `workspace` server on `http://127.0.0.1:<port>/mcp` (the scaffold uses 8330),
  header auth on the credential `WORKSPACE_API_KEY` and the healthcheck tool `workspace_list`. It is a compose service
  (`vera-workspace`, loopback only, no published port) and the `full` preset turns it on.
- The files are the data directory's `workspace/` folder (`VERA_DATA`), mounted into the container, carried by
  `veractl backup` as the `workspace` tree and put back by `restore`.
- Every call from the head carries the signed identity (`x-vera-identity`, audience `workspace`) with the `voice` claim: the
  head maps the agent whose tool makes the call to its voice (`TENANT_VOICE_AGENTS`) and signs it, so no tool
  argument can name a voice. `doctor` makes a real `workspace_list` call as the first voice that mounts the server.

## Running code

- One container per call from the sandbox image (Python with `uv`, Node with npm and pnpm, a
  compiler toolchain, `git`, `curl`, `jq`, `pandoc`, `ffmpeg`, poppler and fonts). Code installs
  what it needs; the pip, uv and npm caches live in the person's home, which persists between
  calls.
- The voice's folder is mounted read-write, so code writes live files directly; the trash is the
  undo.
- Network: any public site, through the egress proxy. Nothing private or on the box's network.
- Isolation: Docker's default seccomp, no extra privileges.
- Caps, all set in the tenant file and each raisable by an administrator up to a ceiling the
  guard enforces:

  | Cap | Default | Ceiling note |
  |---|---|---|
  | CPU per run | 2 | |
  | Memory per run | 2 GiB | |
  | Time per run | 5 minutes | up to 30 when an administrator raises it |
  | Output per run | 500 MiB | |
  | Files per person | 5 GiB | |
  | Home per person | 5 GiB | |
  | Runs at once per person | 2 | |
  | Memory for all runs | 4 GiB | |

- A run may be given a key chosen for that call. It never receives the machine's own keys.
- Repo tasks (clone, run a test, build a PDF) are for public or read-only granted repos. A task
  that writes to a repo or opens a pull request is an assignment.
- A server the call starts can be queried during the call; whatever is still running at its
  end is stopped.
- Headless Chrome is an optional image variant an administrator turns on.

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
