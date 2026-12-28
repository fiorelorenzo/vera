# Workspace: files per person, code in a per-call sandbox

The workspace service gives each person a private file area and lets a voice run commands and
code on it. It runs files and scripts, never repository changes: those are done with the owner's own tools, outside Vera. Decision: `docs/develop/decisions.md`, "A per-person file workspace".

## Files

- One root per tenant and person. The person comes from the signed identity
  (`x-vera-identity`); no tool argument names a person or a voice.
- The service is `src/services/workspace` (thirteen `workspace_*` MCP tools on loopback, audience `workspace`, port 8330, `WORKSPACE_DIR`, `WORKSPACE_QUOTA_BYTES`). The signed identity carries an optional `voice` claim; a voice's call (audience `workspace`) must carry it, and a call without it is refused. The person's view of every folder (paths start with the voice's name) is a separate audience, `workspace-files`, that only the head's Files page signs; a missing voice never widens a call to it. Quota counts live files; the trash is purged after 30 days.
- One folder per voice inside the root. The voice also comes from the signed identity. A voice's
  file tools, its sandbox runs and its sandbox home see only that voice's folder.
- The Files page acts as the person: it shows every folder and moves files between them. That
  is how bytes pass from one voice to another.
- Tools: list, read, `workspace_view_image`, write, edit, move, delete, search and stat, text and capped binary, `workspace_import` ("Files from a hosted Google account"), `workspace_save_attachment` and `workspace_send_to_chat` ("Files between the chat and the workspace") and `workspace_run` (below). Beside the MCP endpoint the service has `GET /v1/file` and `GET /v1/file/stat`, which only the head calls ("Handing a file to another tool"). A path
  that leaves the root (symlinks included) and a write past the quota are refused. A file with a second name on disk (a hard link, which only something outside the folder can make, and which could share its bytes with another person's file) is refused like a symlink: not read, edited, listed, statted or searched.
- **Looking at an image.** `workspace_view_image { path }` answers a text line (`path`, `size`, `type`, `width`, `height`: the file's own, and `shown` when the picture was shrunk) and an MCP `image` content item (base64), so the model sees the picture, for instance a slide a run rendered. The type comes from the file's first bytes, never its name: png, jpeg, webp or gif; anything else is refused with a message saying so. It reads through the same path rules and no-symlink open as every file tool, so it is the calling voice's folder only, and a path that leaves it or crosses a symlink is refused. The cap is 25 MiB (`maxImageBytes`, the cap of every other file path here, since what the model receives is the shrunk copy below); a larger image is refused, with the advice to make a smaller copy with `workspace_run`. What comes back is held to 1568 px on the longest side and 80 KiB: a picture over either is re-encoded by the service (jpeg, or png and then webp when it has transparency; the quality goes down first, then the side, never enlarged). The side cap is there because decoding a full-size photo cost the head more memory than a run could spare (LOR-1383). The byte cap is there because the agents SDK keeps a tool result's image blocks within half of `maxToolResultChars` (400,000 characters at most, 240,000 for a model with a 200,000-token window) and drops a larger block as "omitted oversized atomic tool-content", so a 784 KB re-encoded phone photo never reached the model (LOR-1385). A picture within both is returned as it is, and bytes that do not decode are refused like a file that is not an image. The head turns the image item into vision input for the model (`parsers.ts`, `formatToolContent`; its image limit, `MCP_IMAGE_DATA_MAX_BYTES`, is 10 MiB of base64, above anything the service returns).
- Deleting or overwriting a file moves it to a trash the person restores from.
- **A tree a script made, however deep or large.** Code in a run can nest folders past any path and leave hundreds of thousands of entries, so whatever walks, counts or removes what a run left goes through `src/shared/tree.mjs`: a folder is listed as it goes and everything in it is named through its own handle (`/proc/self/fd/<n>`, opened with `O_PATH|O_NOFOLLOW`), so a folder swapped for a link leads nowhere and a mount is not gone into. A removal (erasure, the trash, a run's clean-up) also renames what is two folders down up to the top before going into it: in a container AppArmor names a file by its whole path and refuses, past 8192 bytes, even to look at it, through a handle or not. What only reads cannot rename, so past that length the quota cannot count: a write and a run are then refused until the outermost folder is deleted or moved (`workspace_delete` and `workspace_move` still work on it), and the Files page shows the quota full. A run is also refused when folders are nested past 3072 bytes of path or the folder holds more than 500,000 entries, since no earlier version of them could be kept, and an export names as left out what is nested past 2048 characters. `tools/proofs/deep-erase-proof.mjs` erases 5,000 nested folders and 500,000 entries with the service held to 512 MB. **A host run of the workspace code therefore needs Linux with `/proc` mounted:** elsewhere a walk or a removal is refused with that reason, and the tests that need it are skipped, or fail in CI (`needsProc`, `deploy/test-sandbox/prerequisites.mjs`).
- **The Files page's routes.** The head's Files page (`docs/develop/head/files.md`) asks the service over HTTP, as the person and never as a voice, on the same loopback port and behind the same bearer: the identity is the signed one of audience `workspace-files` with no `voice` claim (a voice's identity is a 401 on these routes and the person's is refused on `/v1/file`, a voice claim on `workspace-files` is a 403), and the person is the identity's, so a name outside a route's allowlist (a `userId`, a `voice` beside the path) is a 400. These routes alone also take somebody outside the installation (an account only in a team, [the signed identity](../identity.md#somebody-outside-the-installation)): they have one folder, `main`, to list, read, upload into and delete from, and move, trash and restore answer 403; the tools, a voice's file and the sandbox refuse them. `src/services/workspace/person-http.mjs`: `POST /v1/person/upload?path=` takes a new file's bytes into a folder of a voice the person uses (the name rules, quota and 25 MiB cap of `/v1/put`; a taken name is refused), `GET /v1/person/list?path=` (no path: one folder per voice the person uses that mounts the workspace, a voice with no file yet included), `GET /v1/person/file?path=` (the bytes, up to 25 MiB), `GET /v1/person/trash`, `POST /v1/person/move` `{ from, to }` (the destination goes inside a voice's folder, an existing one or one of the person's voices, and nothing is overwritten), `POST /v1/person/delete` `{ path }` (to the trash, never a whole voice folder) and `POST /v1/person/restore` `{ id, voice }`. Paths start with the voice's name and are judged by the same rules as the tools (no `..`, no symlink, no second name on disk); a folder a run is writing answers 409. A refusal carries `code` (`busy`, `taken`, `too_large`, `not_found`, `refused`), which the head words in the person's language, never the service's message.
- Approval: no tool of the workspace asks by default, `workspace_delete` and `workspace_run` included, since the folder is the voice's own and the trash undoes what they remove
  (the owner's rule of 2026-12-16: Vera asks only before what cannot be taken back, `docs/develop/decisions.md`). A tenant that wants a card lists `delete` or `run` in the server's
  `writeTools` (or `approval.ask`; the head strips the server name), and `WORKSPACE_OPTIONAL_WRITE_TOOLS` in `src/tenant/tenant.mjs` is where those names are declared.

## Install

- `features.workspace` turns it on; it needs a `workspace` server on `http://127.0.0.1:<port>/mcp` (the scaffold uses 8330),
  header auth on the credential `WORKSPACE_API_KEY` and the healthcheck tool `workspace_list`. It is a compose service
  (`vera-workspace`, loopback only, no published port) and the `full` preset turns it on. It, `docker-guard-sandbox` and `sandbox-egress` start on the first request and stop after an idle period (`docs/operate/running.md`, "Services that start on their first request"): a run waiting for its answer is never cut by it.
- Runs add the `docker-guard-sandbox` compose service (same profile, the only Docker this service may call), `VERA_SANDBOX_IMAGE` and `VERA_WORKSPACE_HOST_DIR` in both containers'
  environment, and a `timeout` on the `workspace` server entry longer than a run may last (the scaffold writes 360000 for the default five minutes; `veractl doctor` warns when
  `workspace.jobs.timeoutSeconds` plus 30 seconds is more than the entry's timeout). `doctor` also expects both containers to be running.
- Runs reach the public internet through the `sandbox-egress` compose service (its own profile, on wherever `features.workspace` is; `src/services/sandbox-egress`, listening on no port):
  `VERA_SANDBOX_SOCKETS` names its directory of sockets (`<root>/run/sockets/sandbox`, made by the installer and `veractl up`), at the same path on the host and in `workspace` and `sandbox-egress`, which
  mount it, and in `docker-guard-sandbox`, which only names it as the one place a run's extra bind may come from. `doctor` expects the container to be running and healthy (its control socket answers). It holds its own narrow broker key (`sandbox-egress.key` of the state directory, made by `render`, carried by the backup) and not the broker's service key, because it parses traffic from sandbox code, and it makes the lease socket beside the proxy's (Keys below); the workspace service holds another (`sandbox-jobs.key`, the same way: it mints and ends a run's token and cannot lease anything);
  the Network paragraph below says what it does.
- The files are the data directory's `workspace/` folder (`VERA_DATA`), mounted into the container, carried by
  `veractl backup` as the `workspace` tree and put back by `restore`.
- Every call from the head carries the signed identity (`x-vera-identity`, audience `workspace`) with the `voice` claim: the
  head maps the agent whose tool makes the call to its voice (`TENANT_VOICE_AGENTS`, or `own-<record id>` for an agent
  of the person's own, `docs/develop/head/new-chat.md`, "Agents of a person's own") and signs it, so no tool
  argument can name a voice. `doctor` makes a real `workspace_list` call as the first voice that mounts the server, and its `sandbox-run` row makes a real `workspace_run` of a one-line Python script that imports the baked libraries, also as that voice, and when it fails names the part: `guard` (the docker guard is stopped or refuses the run), `image` (missing, or without its libraries), `egress` (the run went without its network) or `quota` (the person's files are at their quota). It is skipped when `features.workspace` is off and offline.

## Running code

`workspace_run` takes `runtime` (`python`, `node` or `shell`), `code` (the script, or for `shell` the command line, up to 100 KiB), an optional `timeoutSeconds` and optional `secrets` (names of keys the code may lease, "Keys" below). It is audience `workspace`
with the signed `voice` claim, like every voice tool: the Files page runs nothing, and no argument names a person, a voice, an image or a mount.

- **One container per call**, from the sandbox image (Python with `uv`, Node with npm and pnpm, a compiler toolchain, `git`, `curl`, `jq`, `pandoc`, `ffmpeg`, poppler, tesseract with Italian and English data, `ocrmypdf` and fonts; the OCR part added about 105 MB to an image of 2.4 GB, and other languages are not in it),
  started through the sandbox guard (`docker-guard-sandbox`, `DOCKER_GUARD_MODE=sandbox`), never the daemon's own socket. The service builds the create body in
  `src/services/workspace/sandbox-shape.mjs` and the guard judges the same shape (`checkSandboxCreate`): uid 1000, no capability, `no-new-privileges`, Docker's own seccomp
  profile, a read-only root with a 512 MiB `/tmp`, an init process, no network interface (`NetworkMode: none`, the only value the guard allows), `python3 -c`, `node -e` or `bash -c` as the command,
  a fixed environment, and two mounts, or three where the installation runs the egress service (below). A body with any other key, set or empty (a `Mounts`, a `MaskedPaths: []`), is refused.
- **The image** is `sandbox.image` of the tenant file, else the release's (`vera-sandbox`, or `vera-sandbox-chrome` with `sandbox.chrome`), named in `compose.env` as `VERA_SANDBOX_IMAGE`
  by every render. A release that names none leaves it empty: the guard still starts and allows no run, and the tool says so.
- **Mounts.** The calling voice's folder, read-write, at `/work` (the working directory), and the person's home for that voice at `/home/sandbox`
  (`people/u-<id>/home/<voice>` of the workspace directory, carried by the backup with the rest). The guard allows a folder and a home of one person and one voice and nothing else, so
  one voice never reaches another's folder or home. The daemon names a bind's source on the host, so the service is told where the workspace directory is there
  (`VERA_WORKSPACE_HOST_DIR`). Where the egress service runs the guard allows one more bind, and only that: the calling person's own socket directory (`<VERA_SANDBOX_SOCKETS>/u-<id>`), read-only, at
  `/run/vera/egress`, of the same person as the folder and the home (see Network). It holds two sockets, the proxy's (`egress.sock`) and the one a run's keys are leased through (`lease.sock`, see Keys); the bind is the same one, so the guard allows no other.
- **The trash.** The folder is snapshotted before the run (a file up to 32 MiB is copied, read through a handle opened with O_NOFOLLOW; a larger one is hard-linked) and compared with it after.
  What the run deleted or rewrote has its earlier version moved to the person's trash, the same one `workspace_delete` and an overwrite fill, so the Files page restores it; a deleted
  folder is one item. A larger file rewritten in place has no earlier version (a hard link shares the bytes): the answer lists it under `rewrittenInPlaceWithoutBackup`. Symlinks the code
  makes are never followed or kept. A snapshot the service did not live to settle is kept as long as the trash.
- **The voice's files are closed while it runs.** Code in a container can swap a folder for a symlink at any moment, so every file tool that names a voice's folder (and the person's view of
  it on the Files page) answers `409: a run of this voice is in progress` until the run is settled; the person's search passes over it, and the voice's other tools and other voices are not affected.
  A voice's own write (`workspace_write`, `workspace_edit`, `workspace_move`, `workspace_delete`, a restore from the trash, and a file saved by a browser mount) does not fail at once while its own run goes: a
  model that sends `workspace_run` and `workspace_write` in one step gets the write after the run. It waits for the run to be settled (its output synced back, its earlier versions in the trash), so the write lands
  after the run's own changes and the two never overwrite each other unseen. The wait is the run's remaining time plus 15 seconds to kill and settle it, never more than two minutes (what a tool call is worth
  holding); past that the call answers `409: this voice's own run is still in progress ... waited about N s for it to end`, and the voice writes again once the run is over. Reads, and the person on the Files page, are
  still refused at once.
  A second `workspace_run` of a voice while its own run goes waits the same way, then runs: runs of one voice go strictly one after the other, however many are queued. Past the bound it answers
  `this voice's own run was still going: waited about N s for it to end`. Other voices' runs are not held back by it.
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
- **Network: the public internet, through the person's own socket.** The container has no network interface at all (`NetworkMode: none`, the only value the guard allows), so a run cannot open a
  raw socket to anywhere, whatever it sets. What it has is a file: the `sandbox-egress` service (`src/services/sandbox-egress`) keeps one proxy on one Unix socket per person, in a directory of its
  own (`<VERA_SANDBOX_SOCKETS>/u-<id>/egress.sock`, mode 0700 and 0600), and a run is bound exactly that directory, read-only. The service asks for the socket before it starts a run
  (`control.sock`, which no run is given); the image's entry (`deploy/sandbox/sandbox-entry`, `egress-forward.mjs`) listens on `127.0.0.1:3128` inside the container, pipes it to the socket and sets
  `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY=127.0.0.1,localhost,::1` (and `NODE_USE_ENV_PROXY=1`, for Node's own `fetch`), so `pip`, `npm`, `pnpm`, `uv`, `curl`, `git` and Python's `requests` reach public sites
  without being told anything. Loopback works, so a server the code starts can be queried in the same call. The proxy is the browser sidecar's in public mode
  (`deploy/browser-container/egress-proxy.mjs`, "`egress: public`" in `docs/develop/servers/browser-container.md`), with these bounds:
  - **No DNS from the sandbox.** The proxy resolves the name itself, once for each connection, and connects to the address it checked. Every answer must be public: loopback, private, link-local
    (the cloud metadata address included), CGNAT (a tailnet), multicast, the IPv6 equivalents, the host's own networks, and a name with one private answer among public ones are refused. An address
    literal is judged like a name that resolves to it.
  - **The installation's own services are refused by name and by address.** Before anything resolves: a name with no dot (a compose service, a container, `localhost`), `localhost`, `.local`, `.internal`, `.lan`,
    `.home.arpa`, `.localdomain`, `.docker`, `.svc`, and the tenant's `domain`, its `domainAliases` and every name under them. After: the addresses the installation's own name answers with, even when public. The refusal is a
    403 whose body says so.
  - **One socket per person.** A run is bound its own person's directory and no other: the guard checks the directory is of the same person as the folder and the home, the root of the sockets and the
    control socket are in no run's reach, and another person's directory does not exist for it. Nothing is published on any port.
  - **Ports 80 and 443 only.** A request or a tunnel to any other port is refused before the name is looked up (a 403 that says the port), so the installation's address is not a way to knock on SSH,
    mail or a database server of a public host. The one exception is a port a key names for its own host (`inject: { hosts: ["api.example.com:8443"] }`).
  - **Two logs and limits for each person.** Under the services' home, never mounted into a run: `<state>/sandbox-egress/logs/u-<id>.log` (4 MiB, then the older part moves to `.1`) has a line for every connection
    let through (host and port), every key lent and every key used or cut, and `u-<id>.deny.log` (1 MiB) the refusals, each reason said once a minute with the host that met it, and then once with how many more there
    were. The two are apart, so a run that asks for what is refused as often as it likes cannot push what was let through out of the record. A person is held to 600 requests a minute (a plain request or a tunnel opened,
    every one counted whether it is let through or refused; what flows inside a tunnel is not counted) and 64 connections open at once; a refusal for either is a 403 to the tool and in the deny log.
  - **No egress service, no network.** An installation without it (or a service that does not answer when a run starts) runs with the two binds and no way out, and the answer says
    `network: none for this run: <why>`. A restart of the egress service takes the network from the runs going at that moment (the socket is made again for the next run that asks).
  What it costs, plainly: a run can send whatever it holds (the person's files, its home) to any public host, so a prompt that talks the model into it is an exfiltration path that a list would have
  narrowed: the owner chose any public site (`docs/develop/decisions.md`, "A per-person file workspace").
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
- **No keys in the run, unless it names them (see Keys).** A run that names none holds no credential: nothing of the machine's, and no value in its environment, its files, its output or the proxy's address. A machine key the tenant file marks `inject`
  (`secrets:`, `docs/develop/servers/secrets-broker.md`, "Injected into a sandbox's requests") and grants to `surface: sandbox` for a person reaches a host through that person's proxy: it asks the secrets broker
  (with a key of the service's own, `sandbox-egress.key`, which opens the lease routes for this caller and nothing else of the broker; `src/services/sandbox-egress/broker-channel.mjs`) for a lease as the person's sandbox, `{ kind: "job", via: "egress" }`, one lease per key and host, reads its value for each request
  and adds `header: <prefix><value>` to the requests to the hosts the key names, replacing any such header the run wrote. For those hosts alone the proxy ends TLS itself, with an authority of its own
  that is permitted for those hosts and no others (a name constraint): the entry fetches its certificate from the proxy (`GET /ca.pem`, a public certificate) and adds it to what `curl`, `pip`, Node and `git` trust
  (`SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO`, `AWS_CA_BUNDLE`, `PIP_CERT`). The authority is made again only when a key names a host none permits, and after six hours; the older one keeps signing for the hosts it permits until it is a day old and `/ca.pem` hands out every one that is good, so a run in flight is not stranded by a rebuild (a key added for a new host mid-run is the one thing it cannot use). The broker judges the grant at every request and writes one `lease.use` row
  (the key, `via: egress`, the host, never the value); a grant taken away cuts the key at the next request, and a key that was cut is asked about again the next time the person's keys are looked at (every run start, at most every 30 seconds). A key whose grant says `mode: ask` is lent only against a standing approval for that host, since a
  sandbox cannot put a question to the person. A person the key is not granted to gets a plain tunnel to the host and no key; another person's socket is not theirs to use. Emptying a home is a run that deletes its files.
- **Keys.** A key the code has to hold as a value (a file an SDK reads, a password a script passes on) is named in `secrets`, up to 16 names. Before anything starts the service has the broker mint a token for this run
  alone (`POST /v1/job-tokens`, job `ws-<12 hex>`, with the service's own key `sandbox-jobs.key`, which mints and ends a token and nothing else, and cannot redeem it: `docs/develop/servers/secrets-broker.md`) for the calling person. The answer to the mint says
  which of the names the token may lease. A name the person's sandbox is not granted, that is another person's, that does not exist or that says `inject` (the proxy adds those to requests, never to the code: the answer says
  for which hosts) is refused with the run not started, the token ended; so is a call on an installation with no broker or no lease socket (the egress service not running), since a run
  that cannot lease would only carry a token for nothing. Otherwise the container's environment holds `VERA_LEASE_TOKEN` (the one value of it that is not fixed, which the guard allows once, of the shape the broker mints, and only
  on a run that has the person's socket directory); the image's entry (`sandbox-entry`) pipes `127.0.0.1:3129` to `lease.sock`, gives `vera-lease` its address and the token as `VERA_RUN_CHANNEL` and `VERA_RUN_KEY` and removes the
  first from the environment. `vera-lease` (`deploy/lease/vera-lease`, in the sandbox image; `docs/develop/servers/secrets-broker.md`, "Using a leased key from a sandbox run") then leases each use for a minute at most (`get`, `file`, `env`,
  `git-credential`; `list` says what the token names), as a job of that person's sandbox. `lease.sock` is made by the egress service beside the proxy's socket (`src/services/sandbox-egress/lease-relay.mjs`): it carries four
  routes and presents the token to the broker with the egress service's own key and the person who owns the socket, which is the only way the broker honours a token (a token that came in on another person's socket, or anywhere else, is a 401),
  and lets nothing through that reveals, lists, ends or approves; the broker alone knows who the token is. The broker judges the grants of the person's
  sandbox (`surface: sandbox`) at every lease and every use, and a grant taken away ends the lease at its next use. A key that asks first (`mode: ask`) is lent only against a standing approval for the host the code names
  with `--host`, since a run cannot put a question to the person. **When the call ends** (done, failed, killed for its time or its disk, or the service could not start the container) the service ends the token, which ends
  every lease it holds (`job.revoke` in the broker's record), before the files are settled; the end is tried three times a moment apart, and a failure is not remembered, so the call's last step asks again. A token whose end the broker still did not hear ends by its own clock, at the time the answer's `keysWarning` says, which is the run's time limit
  and 30 seconds. **When the service stops** it ends the keys of the runs going before it exits (waiting for the broker a few seconds at the most), and **at start** its sweep ends every live token of a `ws-` job that it has not started itself, which is what a service that died mid-run left behind. A leased value is in the memory of `vera-lease` and in the environment or the 0600 file of the command it runs, which is removed when that command ends; the code that was given the key can of course
  print or send it, which is what leasing it to code means, so a person grants a key to the sandbox knowing that. Every use is a `lease.use` row of the broker's record with the key, the person and the job, never the value.
- **Cloud and database keys.** Two types are for code that reaches a cloud account or a database with a key it never holds for good (`docs/develop/servers/secrets-broker.md`, "Cloud and database keys"). Name them in `secrets` like any key
  (`secrets: ["aws-prod", "db-reports"]`) once the person's sandbox is granted them (`grants: [{ person: <email>, surface: sandbox }]`):
  - `aws` (an IAM access key, optionally with a role, a region, a duration and an inline session policy) is never given to the run: the broker makes STS credentials from it at each use, 15 to 60 minutes long, and a run reads them as the AWS CLI and SDKs do,
    through a `credential_process`. `vera-lease aws-config <key> -- <command>` runs the command with a private profile of that kind (a file in the run's temporary files that names the key and holds no credential, removed with the command), so
    `vera-lease aws-config aws-prod -- aws sts get-caller-identity` is the whole call; or write the profile by hand in `~/.aws/config` (`[profile prod]`, `credential_process = vera-lease aws aws-prod`). The credentials are in the memory of the AWS client
    and in no file; a long run refreshes by itself because the client runs the helper again when they end. When the run ends the token ends and the broker mints nothing more; what was made lives out its own clock (STS cannot take a session back), so a key's
    `durationSeconds` and `sessionPolicy` are what bound the damage. The sandbox image does not carry the AWS CLI: `uv run --with awscli aws ...` or `pip install awscli` (through the egress proxy) brings one, and any SDK that reads `~/.aws/config` works as is.
  - `dsn` (a connection string) goes into one command's environment: `vera-lease dsn --host <db host> db-reports -- sh -c 'psql "$DATABASE_URL" -c "select 1"'` (`--as` names another variable; the command is a `sh -c` so that `$DATABASE_URL` is expanded by the command that has it, not by the shell that starts `vera-lease`). A string the tenant file marks `readOnly: true` is lent at once; one that can write is lent only
    against a standing approval for that host, since a run cannot ask (`approval_required` otherwise). The lease is held while the command runs and given back when it ends; it is asked for 15 minutes (`--ttl` changes that, and the broker bounds it), and a command that runs longer than its lease keeps running with the string it has, since a lease only
    bounds the reading of it. The run's end ends any other. The database's own login is not revoked by any of this.
- The sandbox runs files and scripts, never repository changes: a change to a repository is done with the owner's own tools, outside Vera (`docs/develop/decisions.md`, "Vera does no coding").

### Offline runs

`workspace_run` takes three arguments that are not in its schema, `offline`, `folder` and `inputs`, which the head sets for the runs of Vera's rounds ([Initiative](../head/new-chat.md#initiative-veras-own-rounds)). An offline run never sees the voice's folder or home:

- The service makes a fresh directory for the run under `scratch/` of the workspace directory, outside every person's folders, and that directory at `/work` is the run's only mount (`HOME` is the tmpfs).
- Into it go copies of the files of `folder` (one folder under `Vera/`) and, read-only under `inputs/`, of the voice's files named in `inputs`.
- When the run has ended, the regular files it made or changed are copied into `folder`: no link, no device, no hidden name, only documents, sheets, pages and pictures by their extension, no control or direction character in the name, at most 50 files, 25 MiB each and 50 MiB together; what is left out is named in `notCopied`. A folder the run shut is opened again before it is measured or removed, and one that cannot be read, or more than 5,000 entries, counts as over the run's size limit. `inputs/` is never copied back. The directory is removed.
- There is no egress directory, so no way to any host, and no leased key (`secrets` is refused). The container carries the label `com.vera.sandbox.offline`, and the sandbox guard refuses one with that label that has any other mount or a lease token.

### Project checks

With `features.codeChecks`, the code reader asks this service to run a command on a copy of one commit of a linked repository (`POST /v1/check`, [code-reader.md](code-reader.md#running-a-check)): one line of JSON and the tar of the tree, behind a key of the code reader's own (`code-check.key`, which opens nothing else; the workspace bearer does not open this route) and the chat's signed identity of audience `code-read`.
The run is a container like any other with a directory made for it under `scratch/` as its `/work` (the copy, a home, what it installs), the label `com.vera.sandbox.check`, and no folder, home, key or person's socket: the sandbox guard refuses one with that label that asks for more.
Its only way out is a socket the egress service makes for that run (`<VERA_SANDBOX_SOCKETS>/r-<12 hex>/egress.sock`), which reaches `workspace.checks.registries` to read and remembers what it refused. The socket and the directory are removed when the run ends, and the run ends when the request that asked for it is closed.

## Desktops

EXPERIMENTAL, off unless `features.desktop` is on: the service may also open a throwaway LibreOffice desktop for one person and one voice, a container with no network that is thrown away when it closes. Nothing in Vera opens one yet (no route and no tool). It opens a file of the voice's folder, and what is saved in it comes back only as a copy: a new file beside the original, unless the person asked to change that file. What was saved and not copied back is kept 24 hours as a draft under `drafts/`, which no file tool, Files page, run or backup reaches. What it is, whose it is, its limits, its ends and what the guard allows are in [desktop-container.md](desktop-container.md). Their directories are `desktops/` of the workspace directory, apart from every person's folders: no file tool, the Files page, a run or a backup reaches them.

## Files from a browser

A browser mount that a voice mounts with the workspace saves a file from its Chrome profile into that voice's folder (`save_url_to_workspace`, `save_page_pdf_to_workspace`, `docs/develop/servers/browser.md`, "Saving a file from a profile into the person's workspace").
The bytes go from the shim to the service and never through a model. The door is `POST /v1/save?path=<relative path>&mount=<browser mount>[&overwrite=1]` on the service's own port, behind the same bearer as the MCP tools (`serveMcp`'s `http` handler, `save.mjs`), with the raw bytes as the body.

- **Identity.** The same signed `x-vera-identity` as every voice call: audience `workspace`, the person, the `voice` claim. Without a voice it is a 403; another audience, a bad signature or an old one is a 401. The tenant file is read again on each request.
- **Authorization.** The voice must exist, be one the person may use (`canUseVoice`), mount `workspace` and mount the browser mount named by `mount` (which comes from the shim's environment, never a tool argument), and that mount must be one the person reaches (`canReachServer`: a mount with an `owner` is that person's alone).
  Each refusal writes nothing.
- **The name.** Every segment of `path` is cleaned again here, whatever the shim did: no leading dot (so no `.ws-*` temporary name), no separator or control character, at most 200 bytes, at most seven folders; `..`, an absolute path and an empty name are refused. A name already taken is a 409 unless `overwrite=1`, and then the old file goes to the trash like any overwrite;
  the new file is linked into place, so two saves of one name cannot replace each other unseen.
- **Caps.** 25 MiB, counted as the body arrives (a declared length over it is a 413 before a byte is read) and the person's quota as for any write; an empty body is refused.
- **The answer** is `{ ok, path, size, type, sha256 }` (`type` read from the bytes, then the name's extension), and `previousVersion` when it replaced a file.

## Files from a hosted Google account

A hosted Google account answers `get_gmail_attachment_content` and `get_drive_file_download_url` with a temporary link, `http://localhost:<port>/attachments/<uuid>`, that only this machine reaches, and base64 through the model is cut short. `workspace_import { url, path, overwrite? }` (audience `workspace`, the signed `voice` claim like every voice tool, no card) has the service fetch that link itself and save it into the calling voice's folder; the bytes never pass through a model, and the answer is `{ path, size, type, sha256 }`.
The service is made to issue a request only for a link that has the exact shape of such a link:

- **The link.** `http` on `localhost` or `127.0.0.1`, an explicit port, the path `/attachments/<uuid>` and nothing else (no query, fragment or credentials). The fetch is built from the parsed port and uuid and goes to `127.0.0.1:<port>`, never to the text the model wrote.
- **The server.** The port must be that of a `hosted: { kind: google-workspace }` server that its person reaches (`canReachServer`) and the calling voice mounts, by that entry or by another one with the same transport address (a second entry on the same container with a narrower `keep` list), and the voice must be one the person uses and mount `workspace`. The tenant file is read again on each call. Any other port, path, host or scheme is refused before a request is made.
- **The fetch.** No redirect is followed, only a 200 is accepted, 30 seconds at most, and the body is counted as it arrives against the 25 MiB cap. The name is cleaned as in "Files from a browser" and a name that is taken is refused unless `overwrite` is true.
- **Install.** The account must not declare `fileLinks` (`docs/develop/servers/gws.md`, "Files the server hands back"): with it the head turns the link into a file of the conversation and the model never sees the URL. A voice that saves attachments to its folder mounts the account and `workspace`, and nothing else changes.

## Files between the chat and the workspace

The chat has its own file store (LibreChat's, under `/uploads/<userId>/`) and the workspace has the voice's folder; neither reached the other. Two tools move a file across without its bytes passing through a model. Both are **carried out by the head**, since only the head reaches the chat's file store: the service lists them so the model sees them, and answers `carried out by the chat head` when it is asked to run one (a call of a machine client, say). The server's rendered entry says `workspaceChatFiles: true`, which is how the head knows (`render` emits it for the server named `workspace`; `docs/develop/head/tool-files.md`, "Files between the chat and the workspace", has the head's side).

- **`workspace_save_attachment { file_id, path?, overwrite? }`** saves a file the person attached to the conversation into the calling voice's folder. The `file_id` is the one written under the person's message. The head accepts only a file the requesting person owns, of their tenant, and of this conversation (the rule of a mail attachment); any other id, another person's included, is "not found". It reads the bytes from the file store and sends them to `POST /v1/put?path=<path>[&overwrite=1]` with the raw bytes as the body, behind the same bearer and the same signed identity as every voice call (audience `workspace`, the person and the `voice` claim of the agent whose tool ran).
  The route (`put.mjs`) asks what `POST /v1/save` asks, minus the browser mount: a voice that is one of the installation's, that the person may use and that mounts `workspace`. The name is cleaned as in "Files from a browser", a name already taken is a 409 unless `overwrite` is set (the old file goes to the trash), the body is counted as it arrives against 25 MiB and the person's quota applies. Without a `path` the file keeps its own name. The answer is `{ path, size, type, sha256 }` (and `previousVersion`), never the bytes.
- **`workspace_send_to_chat { path }`** hands a file of the voice's folder to the person as an attachment of the answer. The head reads it with `GET /v1/file` (as for `fileRefs`), stores it through the file strategy as a file record owned by the requesting person (`context: message_attachment`, the conversation, the type from the bytes, then the name), and attaches it to the answer the way a tool's file is: the chip under the answer, with the download route that checks ownership, so the person and nobody else opens it. The answer to the model is a note with the file's name, type, size and `file_id`.
- **The cap** is 25 MiB for both, the cap of `fileRefs`: a conversation file whose record says it is larger is refused before it is read (`"<name>" is 26.0 MB, over the 25.0 MB a workspace file can be`), a stored file that turns out larger than its record is refused while it streams, a workspace file past it is refused by its declared size (`over the 25.0 MB a file can be to reach the chat`), and an empty one is never handed over. Every refusal is a message written for the model and the receipt reads it as a call that did not run.
- **A file kept only as extracted text** (a text-only upload) is saved as that text, since the original bytes are not stored.
- **No card.** Neither tool asks: the folder is the voice's own and a name already taken is refused. A tenant that wants one lists `save_attachment` or `send_to_chat` in the server's `writeTools`.

## Handing a file to another tool

A file reaches Drive, a mail or a page without passing through the model: the model names it by path and the head puts the bytes in. `servers[].fileRefs` of the tenant file lists, for a server,
the tool and argument pairs that take a file's bytes:

```yaml
servers:
  - name: gws-personal
    # ... transport, auth, identity, fileLinks as before
    fileRefs:
      - tool: create_drive_file          # the tool as the server names it
        argument: base64_content         # the argument that takes the bytes
        shape: base64                    # standard base64 in a string (the only shape so far)
        sha256: base64_sha256            # optional: another argument, the bytes' SHA-256 in hex, set by the head
        mimeType: content_mime_type      # optional: another argument, the media type, set from the extension when the model gave none
```

It needs `features.workspace`. Whether the call asks first is the tenant's choice (`writeTools`, `approval.ask` or `gateUnclassified` with the tool not in
`readTools`), since a workspace file's bytes leave with the call. And `render` writes it into `mcpServers.<name>.fileRefs` of `librechat.yaml` and `TENANT_WORKSPACE_URL` (the service's own loopback address)
into the head's environment, beside `TENANT_VOICE_AGENTS`, which the render now writes wherever the workspace is on and not only with the skills feature.

- **What the model sees.** The catalog widens each declared argument to take the string it took or `{ "workspace_path": "<path in your folder>" }`, and its description says so, so the tool's own input check
  accepts the object (`packages/api/src/mcp/fileRefs.ts`, applied where the tool list becomes the catalog). A tool that is not declared, or an argument the tool does not advertise, is left alone.
- **What the head does.** Right before the call leaves (`api/server/services/mcpWorkspaceFiles.js`, inside `callUpstream` of `createToolInstance`, after the approval and with the person known), it replaces
  the object with the file's bytes in the declared shape and sets the companions: the checksum always (a value the model wrote could only disagree), the media type when the model wrote none. It reads the file
  from the workspace service with `GET /v1/file?path=` (`file-http.mjs`), behind the same bearer as the MCP endpoint (`WORKSPACE_API_KEY`) and with the signed identity, audience `workspace`, carrying the `voice` of
  the agent whose tool makes the call: the folder read is that voice's, a path that leaves it or crosses a symlink is refused, a folder a run is writing is closed (409), and an identity with no voice is refused (403).
  The service answers up to 25 MiB for a file (413 past it) and the head holds the files of one call to 25 MiB together. The route is on the service's loopback port; no port is published.
  A model sometimes writes the object as a JSON string (`"{\"workspace_path\": \"<path>\"}"`), because the argument also takes a string (LOR-1386, measured 2026-12-16: the Drive server refused it as base64). The head reads
  such a string as the reference it spells, the card names its file too, and only that: the string must start with `{`, parse as JSON and be an object whose one key is `workspace_path`; any other string, base64 included, is left as the model wrote it.
- **Fails closed.** A path that is not `{ "workspace_path": "<path>" }` alone, an agent that is no voice, a file that is not there, over the cap or refused, an installation with no workspace or a call with no signed
  person refuses the call before the server sees it, with a message written for the model; the write receipt reads it as a call that did not run (`WorkspaceFileError`), so the next approval can run it.
- **The bytes are in the request and nowhere else.** The stored message, the approval card, the write receipt and the ledger carry what the model wrote, the path. The card names the file and its size (the head asks
  the service for `GET /v1/file/stat` when the pause is built and adds `files` to the request, never to its arguments) and says so when it cannot read the file.
- **Approval, and what the person approved is what leaves.** The tool's own approval is unchanged: a Drive write asks, and the person approves the call the card shows. `GET /v1/file/stat` answers `{ name, type, size, modifiedAt, sha256 }`
  (the digest is of the bytes in the folder now, so it reads the file); the card shows the name, the size and the first 12 characters of the digest. The head reads the folder of the voice that owns the paused call: for a call a subagent makes, the voice of
  the subagent the pause names (`subagent.agent_id`, the agent the call is later created and run with, so the card and the send read one folder, and the parent chat voice is never asked); for any other call, the one voice of the agents
  of the run that hold the tool (by its key or by mounting its whole server). Where that is not one voice (two voices hold it, or none, or the subagent is no voice), the card says "file not verified" and looks in no folder. The digest goes with the approval to the call
  that sends it (`takeApprovedFiles`, kept like the approval itself): if the bytes read at send time have another digest, the call is refused with that said, nothing is sent, and the model is told to ask again. The call's receipt identity
  includes the digests of its files, so the same path with other bytes is a new send and never a replay of the first. A call that was not asked about (a remembered "always allow") has no card to hold it to, and is held only to the digest taken when the call started.
- **A conversation's own file** (`{ "file_id": ... }` in a mail's `attachments`, `docs/develop/head/tool-files.md`) is the other way in and is untouched; a workspace file goes into a mail's attachment through the browser or the sandbox, or
  by saving it to Drive first and sharing the Drive file.

The live tenant's Google accounts declare the one pair `create_drive_file`, `base64_content`, with `sha256: base64_sha256` and `mimeType: content_mime_type` (`docs/develop/servers/gws.md`, "A workspace file in Drive").

## Boundaries

- Sandbox code never drives a logged-in browser profile. Browser work stays in the gated browser
  mount; bytes cross between browser and sandbox through the workspace (a browser mount saves into the voice's folder, "Files from a browser").
- LibreChat's own `execute_code` and `bash_tool` stay unequipped for voices, and its Code API is
  not used. A tenant file whose role names `RUN_CODE` does not load, since the bit would reach LibreChat's hosted Code API by default
  (`docs/develop/decisions.md`, "Vera keeps one sandbox").
- Docker, SSH and the Mac belong to the secrets project (`docs/develop/servers/secrets-broker.md`), not
  to this service.
