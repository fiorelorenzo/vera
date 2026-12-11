# Backup and restore proof: a Docker-in-Docker server, 2026-11-01 (LOR-778)

The proof ran in a throwaway `docker:dind` container (Docker 29.9.2, 6 GB memory ceiling, removed afterwards with its volumes), under the box's Docker-in-Docker lock. The product
images were built from this branch (`docker build --target services`) and loaded with `docker load`, together with the head's base image, `mongo:8.0.20` and a browser image tagged as the
default browser reference; `install.sh` was copied in. Nothing of the box's own installation (its containers, volumes, `~/infra`, `~/.local/state`) was read or written, except the one
read-only `--dry-run` at the end.

## What was proven, and how

| Claim | Evidence below |
| --- | --- |
| a backup of an installation with a conversation, a memory volume, an artifact and a made browser profile with a cookie is one encrypted file | "1. The installation" and "2. The backup" |
| a second fresh installation restores it, and the owner signs in and finds them | "4. Restore onto a second fresh installation" |
| restore refuses a wrong key, and a non-empty installation | "3. Refusals" |
| the Settings area's backup (the owner only, a directory outside the home, a key shown once) writes a copy the same restore opens | "2. The backup" |
| the one-time import of a devbox layout reads, and does not change, what it reads, and restores into a fresh installation | "5. The devbox layout" |

## 1. The installation

`install.sh --features full --id vera --ingress none` (`--skip-up`), then the tenant's features were trimmed to what the proof needs (no Hindsight image, no coding agents) and the installer was run again:
`doctor` passed (`websearch`, `artifacts`, the units `browser-broker`, `docker-guard`, `websearch`, `artifacts`, `settings`). Then, through the product's own routes:

- an artifact (`POST /artifacts`, the artifacts service): `{"slug":"proof-sheet", ...}`;
- a made browser profile and a cookie export imported into it (`POST /v1/browsers`, `POST /v1/browsers/shop/cookies` on the Settings service): `{"total":1,"landed":1,...}`, which started a real
  Chrome container, wrote the cookie store and stopped it; the volume `assistant-browser-vera--shop--profile` carries the labels `created=true`, `port=9600`, `purpose`, `profile=shop`, `tenant=vera`;
- one conversation with two messages in the head's database (inserted with `mongosh`, as a real chat needs a model key);
- a stand-in for Hindsight's volume: `librechat_hindsight-data` with a marker file and a 200 KB random file. **Hindsight itself was not run** (a 6 GB image the proof does not need): the volume
  path of the backup and the restore is the same code for any volume, and this is that path's evidence, not Hindsight's.

Facts recorded before the backup: the stand-in file's digest `970016392905e4d7`, the cookie file's digest `50bf0938f7f9cde6` (owner uid 10001), the conversation id `11111111-2222-4333-8444-555555555555`.

## 2. The backup

```
$ sh install.sh --version r3br backup --out /out/a --new-key-file /out/keys/a.key
made the backup key /out/keys/a.key (fingerprint cefd5491). Keep a copy of it somewhere that is not this machine: ...
history:tenant: 0.1 MiB
tree:tenant ... tree:config ... tree:credentials ... tree:artifacts ... tree:push ... tree:state ... tree:svc-state
stopping assistant-librechat for the copy
tree:data: 0.0 MiB
mongo:head: 0.0 MiB
volume:compose:librechat-data: 0.0 MiB
starting assistant-librechat again
volume:compose:hindsight-data: 0.2 MiB
stopping assistant-browser-vera--chat, assistant-browser-vera--chat--egress for the copy
volume:browser:assistant-browser-vera--chat--profile: 7.0 MiB
starting assistant-browser-vera--chat, assistant-browser-vera--chat--egress again
...
volume:browser:assistant-browser-vera--shop--profile: 6.8 MiB

Backup written: /out/a/assistant-vera-20261101T055215Z.asbk (14.4 MiB, 16 entries).
```

The head was stopped for the database, the head's files and its own volume only; it was running again before Hindsight's volume was read. The key file is in `/out/keys`, not next to the copy
(a key file in the copy's directory is refused by the command; that refusal is a unit test, not part of this run).

```
GET  /v1/backups                   -> supported, dir /srv/assistant/admin/backups, key.present false, no copies
PUT  /v1/backups/settings {"dir":"/out/settings-copies"}   -> 200 (a directory outside the home: written through a container)
PUT  /v1/backups/settings {"dir":"/out/not-made-yet"}      -> 400 "... does not exist on this machine: make it first (install -d -o 1000 -g 1000 ...)"
GET  /v1/backups as someone who is not the owner           -> 403 forbidden "only the installation's owner may back it up"
POST /v1/backups/run               -> 202 {"ok":true,"id":"85d95d754ea24d5a","newKey":"<64 hex>"}
GET  /v1/backups  (nine seconds later) -> last: { ok: true, name: "assistant-vera-20261101T055301Z.asbk", bytes: 10920607 }, key.present true
```

That copy is a file `0600` owned by uid 1000 in `/out/settings-copies`; `restore --dry-run --force --key-file <the key shown once>` reads it to its end: "the backup is whole: 16 entries", the
same sixteen entries as the command's.

## 3. Refusals (on the second installation, before anything was restored)

```
$ restore <copy> --key-file /out/keys/wrong.key
reading the backup to its end before anything is changed ...
restore: the passphrase or key is wrong, or this is not a backup made by this product

$ (a conversation seeded into the fresh installation)
$ restore <copy> --key-file /out/keys/a.key
the backup is whole: 16 entries, taken 2026-11-01T05:52:15.741Z, from an installation of tenant vera
restore: this installation is not empty: it holds 1 conversations. A restore replaces everything an installation holds. Restore onto a fresh installation (install.sh with --id vera), or pass --force ...
```

(the sentence says "1 conversations" in this run; it was fixed to the singular afterwards). Nothing was stopped or written in either case (`docker ps` unchanged).

## 4. Restore onto a second fresh installation

The first installation's containers, volumes and root were removed; a second one was made with `install.sh --id vera --admin-email fresh-admin@example.test` (another admin, another password,
every credential freshly generated), the seeded conversation deleted, and:

```
$ sh install.sh --version r3br restore /out/a/assistant-vera-20261101T055215Z.asbk --key-file /out/keys/a.key
... (the head's image is built again from the restored brand, `up`, agent sync, restart, `doctor`: every check pass) ...
Restored 16 parts of tenant vera.
```

What the owner finds on the second installation (`curl` against `127.0.0.1:3080`):

- `POST /api/auth/login` with `owner@example.test` and **the first installation's password** answers a token and the user (`role: ADMIN`); the second installation's own admin no longer exists (`404`);
- `GET /api/convos` lists `Restore proof conversation` (`conversationId 11111111-...`, the first installation's user id), and `GET /api/messages/<id>` returns both messages, "Remember that the proof word is pelican.";
- `GET /artifacts` on the artifacts service lists `proof-sheet` (`"project":"proof"`, created 05:51:10, the first installation's time);
- `librechat_hindsight-data` carries `memory-item-the-proof-word-is-pelican` and the same file digest `970016392905e4d7`;
- `assistant-browser-vera--shop--profile` exists with the same five labels (`created=true`, `port=9600`, `purpose`, `profile`, `tenant`), `Default/Cookies` has the digest `50bf0938f7f9cde6` and owner uid 10001;
- the tenant's git history is the first installation's five commits (the installer's two and the three of the proof), the identity key and the credentials are the first installation's; the agent sync
  said `updated Assistant agent_...`, not `created`: no duplicate agent.

Not run: the real Hindsight (above), a restore of an `acme`/`tunnel` ingress (the proof used `--ingress none`), and the Backup area in a browser (the client has its own tests; this proof called the routes it talks to).

## 5. The devbox layout, on fixtures

`/fx/home` is a fixture shaped like this box's devbox, with invented content (`tenant vera`, one other tenant in the same git repository, a credentials directory with a `path:` reference to a
sibling directory, `install.env` naming the credentials, data and push directories, the services' state under `~/.local/state`, `~/.local/share/assistant/vera/skills`, an artifacts directory, a
database data directory written by a throwaway `mongod` that was stopped cleanly, the three named volumes of the devbox's other projects, two Chrome profiles with caches and a `backups` directory).
101 files, 187 entries; their digests, names, modification times and modes were recorded before and after.

```
$ HOME=/fx/home assistant backup --from-devbox --tenant vera --out /out/dev        (a container named hindsight uses the Hindsight volume)
backup: hindsight is running and writing the files that would be copied: stop it first (docker stop hindsight) for a copy that is whole, or pass --quiesce ...

$ ... --quiesce
history:tenant ... tree:tenant ... tree:config ... tree:credentials ... tree:credentials-shared ... tree:skills ... tree:artifacts ... tree:push ... tree:state ... tree:svc-state ... tree:data ... mongo:head
stopping hindsight for the copy
volume:compose:hindsight-data: 0.1 MiB
starting hindsight again
volume:extra:openwa-data ... volume:extra:telegram-data ... profile:chrome:personal ... profile:chrome:scratch
Backup written: /out/dev/assistant-vera-20261101T055919Z.asbk (0.3 MiB, 17 entries).

$ diff before after            contents: identical (101 files); names, mtimes and modes: identical (187 entries)
```

The database was dumped from a **copy** of the fixture's data directory (the fixture has no running database container), opened by a throwaway `mongo:8.0.20`; the scratch directory and the
container were removed.

Restore onto a fresh installation (`install.sh --features full --id vera --skip-up`: at the time of this proof `--skip-up` still started the head and its database; it now starts nothing, and restore starts the database itself when it has to ask whether the installation is empty. `--features full` is what gives the tenant a browser, so that the profile volumes have somewhere to go):

```
restoring history:tenant ... tree:tenant ... tree:config ... tree:credentials ... tree:credentials-shared ...
the restored tenant's deployment profile is tunnel, not compose: it is not rendered
restoring tree:skills ... tree:artifacts ... tree:push ... tree:state ... tree:svc-state ... tree:data ... mongo:head ... volume:... profile:chrome:personal ... profile:chrome:scratch
the restored tenant is not on the compose profile (it is the devbox's): nothing was started. Make the tenant a compose install (...)
Restored 17 parts of tenant vera.
```

Found afterwards: the tenant file is the devbox's (`harness: local`, `profile: tunnel`); its git log is the fixture's two commits plus `restore: the tenant as it was backed up` (the uncommitted line
of the working tree), with **no** commit or file of the other tenant; the vault, identity and audit keys, the inbox token and the push key are the devbox's; the credentials directory holds the
installation's own credentials **and** the devbox's `jwt-secret.secret` (`devbox-jwt-secret`) and `personal/linear.pat` under the shared credentials directory (mode 0700); the services' state is under
`home/.local/state` (`agent-escalation`, `assistant/vera/{watch,pages,skills,routine-notify...}`); skills, artifacts, push, images and uploads are in place; `librechat_hindsight-data`,
`librechat_openwa-data` and `librechat_telegram-data` carry the markers and the digests of the devbox volumes (`fdb6dbdc69dc7d20` for the Hindsight stand-in's blob), labelled as compose volumes; the
two Chrome profiles are volumes `assistant-browser-vera--personal--profile` and `--scratch--profile` with the made-profile labels, `Default/Cookies` intact, owner uid 10001, and the caches left out;
the database holds the fixture's conversation, message and account (`A devbox conversation`, `hello from the devbox`, `owner@example.test`).

A first attempt found two defects that this branch fixes: the helper container mounted a volume at `/data`, where the database image declares volumes of its own (refused with a read-only
mount error), and the imported profile came out owned by uid 1000, not the browser's 10001 (`tar --owner` does not apply to extraction).

## 6. The real devbox layout, read-only

`assistant backup --from-devbox --tenant <this box's tenant> --dry-run` on this box lists what a backup would hold, from the real layout, and touches nothing: the history, the tenant, config,
credentials and the shared credential files, skills, artifacts, push, state, the services' state, data, the database, the three volumes (and the containers that use them) and six Chrome
profiles. No archive was written from the live directories.
