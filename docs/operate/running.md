# Backup, updates and running an installation

What to do once Vera is installed ([install.md](../self-host/install.md)): back it up, update it, roll it back and see what is running.

## Backup and restore

One command writes everything an installation holds as one encrypted file, and one command puts it back on a fresh installation:

A backup is refused while an update runs and an update while a backup does, as is one while `veractl vault` changes keys, and a restore refuses a backup whose Hindsight memory was embedded with another model than the release configures: restore a backup taken before a release changed the model under the release it was taken under, then update (`docs/develop/servers/hindsight.md`, "Embeddings and ranking").

```sh
# on the machine, as a user who may use Docker (the same wrapper as the installer)
./deploy/install/install.sh backup --out /mnt/offsite --new-key-file ~/keys/vera.key     # the first time: makes the key
./deploy/install/install.sh backup --out /mnt/offsite --key-file ~/keys/vera.key
VERA_BACKUP_PASSPHRASE=... ./deploy/install/install.sh backup --out /mnt/offsite         # a passphrase instead of a key file

# on the new machine, after `install.sh --id <the same tenant id> --skip-up ...`
./deploy/install/install.sh restore /mnt/offsite/vera-<id>-20261101T030000Z.asbk --key-file ~/keys/vera.key
```

`install.sh backup` and `restore` run `veractl backup` and `veractl restore` in the installer's container with the root, the Docker socket, the secret file and the directory named by the flags mounted (the key file read-only, `--out` read-write: made for uid 1000 when it does not exist, otherwise it has to be writable by that user). The script's own options (`--root`, `--registry`, `--version`) go before the word `backup` or `restore`, and name the same images the installation runs.

**The secret is yours, never the copy's.** A copy is encrypted with AES-256-GCM under a key from a passphrase (scrypt) or from a key file of 32 random bytes (`--new-key-file` makes one and refuses to replace an existing file). Nothing about the secret is written next to the copy: a key file in the directory a copy goes to, or in the directory that holds the installation's own keys, is refused. A passphrase is never an argument: `--passphrase-file`, `VERA_BACKUP_PASSPHRASE`, or a prompt that does not echo. **Without the secret a copy cannot be opened and nothing can recover it**; keep it on a machine that is not this one.

**What a copy holds:**

| Part | What it is |
| --- | --- |
| the head's database | every conversation, message, account (with its password hash), agent, stored connector token and preference, by `mongodump` run inside the database's container while the head runs |
| the head's files | uploads and images (not those kept in a bucket, `storage.files`: the bucket is the operator's to protect), Google Workspace tokens, the hosted accounts' sign-ins, the subscription proxy's accounts |
| Hindsight | its memory, by `pg_dump` run inside Hindsight's container against its own Postgres while it runs (the embedding model it downloaded is not in the copy: a restored Hindsight downloads it again). Only when its container has stopped or was never started is its volume copied as files instead, which is consistent because nothing writes to it (the state is checked again just before the read, and a Hindsight that started meanwhile stops the copy); a container that is restarting or paused stops the copy with a message to try again. With `memory.database` it is dumped from that server by a client container, Hindsight running or not ([below](#a-database-of-your-own-for-the-memory)) |
| keys and credentials | the vault key and retired keys, each person's and the installation's wrapped keys and their wrapping key (`vault-keys/`, which is why a copy made before a person is erased still opens what their key sealed), the identity and audit keys, the push key pair, every credential file of the tenant (and the ones it takes from another directory by `path:`) |
| the tenant | its directory and its git history (the Settings area's history and undo), and the Settings state: the audit trail, the jobs, the record of browser profiles |
| browser profiles | every profile volume of the tenant's browsers, made ones included, cookies and logins with them, copied as they are |
| the workspace | every person's files, trash included (only with `features.workspace`) |
| the rest | saved artifacts, the skills working copy, push subscriptions, the agent id map, the escalation gate store the services' working state (watches, pages, scheduled-chat notices) and every project's pages |

**A bucket as the destination.** `--out s3://<bucket>/<prefix>` (and the same text in the Settings area's Backup folder) uploads the copy to a bucket, on AWS or any S3-compatible store, as a signed multipart upload: what leaves the machine is the encrypted archive, never the key, and a copy that fails halfway is never listed as one. The bucket is reached with `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, else the keys of the tenant's `storage.files.credentials`, else the host's instance role (`s3:PutObject`, `GetObject`, `ListBucket`, `DeleteObject`, `AbortMultipartUpload`); The region is the one the address names (`s3://<bucket>/<prefix>?region=eu-central-1`, quoted in a shell, and written the same way in the Settings folder), else `AWS_REGION`, else that of `storage.files`, else `us-east-1`; `AWS_ENDPOINT_URL_S3` names another store. `restore s3://<bucket>/<prefix>/<file>?region=<region>` reads it back; a fresh installation has nothing of the old one, so name the region there too, and give the restore the same `AWS_*` variables (`install.sh` passes them on) or run it on a host with the role. Every part is sent with its checksum, which a bucket with Object Lock asks for. Keep it in another bucket than the files: a copy beside them is lost with them. Copies are written and pruned with the keys or role the installation also uses for its files, so whoever takes over the head could delete them: give the copies' bucket versioning or object lock, and an identity of its own where you can (Settings takes no separate keys yet). Pruning only ever removes this installation's own copies, so two installations can share a prefix. A restore checks the files' bucket at the store the copy names, whatever `AWS_ENDPOINT_URL_S3` says for reading the copy.

```sh
AWS_ENDPOINT_URL_S3=https://minio.example.com AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \
  ./deploy/install/install.sh backup --out s3://vera-copies/prod --key-file ~/keys/vera.key
```

With `storage.files.kind: s3` the uploads and pictures are in the installation's bucket and **not in the copy** (the `images` and `uploads` folders it carries are then nearly empty): protect the bucket with its own versioning or replication ([servers/file-storage.md](../develop/servers/file-storage.md)). The copy records which bucket that is, and a restore says what it must still hold and refuses, before anything changes, when the bucket does not answer. It does not hold the images (the product's: `install.sh` gets them), the search index (the head rebuilds it), caches, a made profile's Chrome cache, or the update history. Nor does it hold what the coding work of earlier releases left on disk (the run records and worktrees in `home/.local/state/agent-pickup`, the clones in `home/projects`, the sealed GitHub App records in `settings/github`): a copy made before this was dropped carries the first and the last, and a restore of it reads past them. `install.sh coding-data` lists what is left, writes the run records to an archive and removes all three after you confirm. The proxy's certificates are carried, so a restored `acme` ingress does not ask the certificate authority again. [architecture.md](../develop/architecture.md#what-a-backup-carries) lists what is lost for good without each part.

**While it runs**, nothing is stopped or restarted: the head, Hindsight, OpenWA, Telegram and every browser profile keep answering, and a running browser profile stays running and a stopped one stays stopped. Each part is read in the way that is as consistent as that allows, and what is not fully consistent is said here:

- **The head's database and Hindsight's** are dumped by their own servers. `pg_dump` is one snapshot of all of Hindsight's schemas; `mongodump` has no snapshot at all here: the database is a standalone `mongod`, which has no oplog for `--oplog` to replay, so each collection is read as it is while the dump goes on, and a collection can reflect writes made during its own read. A conversation written meanwhile can therefore be in one collection and not in another (a message whose conversation is missing, or the reverse). The loss is at most what was written while the dump ran, never a damaged database.
- **Files the head writes** (uploads, images, the workspace, artifacts) are copied while the head runs, so an upload made during the copy can be in the database and not on disk, or the other way round. The credentials, the tenant and the services' state are written whole by their writers (a temporary file and a rename), so a copy never holds half of one.
- **OpenWA's and Telegram's volumes and every browser profile** are plain file copies of a service that is running. A file written at the instant it is read can be torn: Chrome and OpenWA keep SQLite and LevelDB files open (a browser profile's cookies and history, OpenWA's `main.sqlite` and its Chromium profile), Telegram its session file. When tar sees a file change under it, the backup says so by name (a warning in the command's output and in `last.warnings` of the Settings area's Backup state) and still finishes: the copy is whole, but that part is not a snapshot. The risk is that a restored profile or session does not open, and that person signs in or links the device again; the rest of the copy is not affected. A Chromium lock a copy carries (`Singleton*`) does not block the restored profile: OpenWA's entrypoint removes `/app/data/sessions/*/Singleton*` on every start, and the browser container's entrypoint removes its profile's `SingletonLock`, `SingletonCookie` and `SingletonSocket` before it starts Chrome. It cannot be removed without stopping the service, which the copy no longer does: take it when nobody is using the browsers, and check a copy that matters by restoring it on a throwaway installation (`doctor` passes there when the installation came up, but a browser login or a linked device is only proved by using it).

Take a copy when nobody is in the middle of a long answer or an upload: a copy then holds what the head held at that moment, and one taken mid-answer holds the answer up to the last message that was saved.

**Restore** refuses anything but a fresh installation: the tenant id in the copy has to be the installation's (`install.sh --id <id>`), and the installation must hold no conversation, message or uploaded file, no saved artifact, no browser profile made in Settings, and no more than the two accounts the installer makes. `--force` replaces an installation that holds something. In order: the whole file is read first (a wrong passphrase or a damaged copy stops it here with nothing changed); the installation is stopped; the tenant and its history, the keys and the credentials are put back; `veractl render` runs; every directory, the database (its data directory emptied so it starts again with the restored password, then loaded with `mongorestore`), Hindsight (its volume emptied, Hindsight started so that it makes and migrates its own database and, once healthy, that database is emptied (every schema and extension) and `pg_restore` loads the memory into it; the first start downloads its embedding model again) and the volumes are restored; the head's image is built again from the restored brand; `veractl up` starts everything and runs `doctor`. Sign in with the account you had: the accounts are the copy's, not the installer's first admin. `--dry-run` reads the copy and says what it would replace; `--skip-up` stops after the files are in. A copy taken before Hindsight was dumped carries Hindsight's volume as files, and restores as before (its volume is unpacked); a copy that holds a Hindsight dump needs this release or a later one to restore, and a Hindsight of the same image as the one that made it (the copy names it; a restore onto a release that runs another one is refused before anything is stopped, as for the embedding model: install the release the copy was taken under, restore, then update, which migrates the data).

**A memory on a database of your own** is loaded back into it, checked first as `up` checks it. A database that already holds memories is left as it is, and the report says so: it outlives the machine, so it may be newer than the copy; `--force` replaces them. To restore onto a new machine, install without `memory.database`, then restore: the copy brings the setting with it.

To prepare the target, run `install.sh --id <the copy's tenant id> [--features full, for a copy with browser profiles] --skip-up`: it writes and renders the installation and builds the images, and starts nothing.

**From the Settings area** the owner (`access.owner`, not just an administrator) has a Backup area: "Back up now", the folder the copies go to (any directory of the machine, written through a container that mounts it, which must be writable by uid 1000), a schedule (every day or week at a time, how many copies to keep) and the key the product holds so a scheduled copy needs nobody. The first copy makes that key (`<config home>/backup/<id>.key`, 0600) and shows it once; it is in no copy, a copy is never written where it is, and `restore --key-file` opens every copy made from the area. A restore is a command on the machine, not a button.

## Exporting an installation's data

`veractl export` writes everything the installation holds, or everything of one account whose access has ended, in open formats. It is run on the machine, by whoever operates it: the archive holds private chats and memory, which that person can already read, and no page of the app asks for it.

```
./deploy/install/install.sh export --out /mnt/offsite                                  # the whole installation
./deploy/install/install.sh export --out /mnt/offsite --person ada@example.com         # one person whose access ended
VERA_EXPORT_PASSPHRASE=... ./deploy/install/install.sh export --out /mnt/offsite --encrypt
```

The archive is a zip, mode `0600`, owned by the user the services run as (uid 1000). `index.html` comes first. `people/<address>/` holds for each person what their own export holds ([A person's own export](../administer/multi-user.md#a-persons-own-export)). `team/`, only in the export of the whole installation, holds what belongs to nobody alone: the teams and groups, the agents, chat projects and project pages a team owns or everybody reads (what a person made for themselves is in their own folder), the configuration and the history of who changed it, the team's skills and the shared memory. The configuration is the file as it is, so it can name a person's own connectors.

**No password, token or key is in it.** The configuration is written with every value that could be a credential left out (headers, variables, arguments, secret fields) and every address cut to its host; `team/to-type-again.md` names what has to be typed again. What a person wrote in a chat or a file is there as they wrote it.

`--encrypt` takes the passphrase from `VERA_EXPORT_PASSPHRASE`, `--passphrase-file` from a file. The file then opens with `openssl` alone; the encryption hides the content and does not prove that nobody changed it:

```
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -in <file>.zip.enc -out <file>.zip
```

The running head prepares it, in the background, one export at a time: a restart does not lose it, and running the same command again takes up one that is not finished; a finished one is made again, so what you get is never old. The command takes the archive out and removes it from the installation. It needs free disk for two copies of the data in the installation, and in `--out` for one more, two when encrypting. The 4 GB limit of a person's own export does not apply; what does not fit on the disk is left out and named in `index.html`. Each run is written in the audit log (`user.data_exported`).

There is no import of it into another installation. To move an installation, use [backup and restore](#backup-and-restore).

## A database of your own for the memory

By default the memory is in the Postgres inside Hindsight's container, in a volume of the machine. It can be in a PostgreSQL you run, or one a provider manages, instead: Hindsight then keeps nothing on the machine but its embedding model.

The server has to be PostgreSQL 17 or 18 with pgvector 0.8 or newer, reached directly (not through a transaction pooler) and close to the machine: a recall is some twenty round trips. It has to be reachable from Hindsight's container, so not on the machine's own loopback address. Give this installation a database of its own and a role that owns it, and have an administrator create the extension once:

```sql
CREATE ROLE vera_memory LOGIN PASSWORD '...';
CREATE DATABASE vera_memory OWNER vera_memory;
\c vera_memory
CREATE EXTENSION vector;
```

Put the connection URL in a file of the installation's credentials and name it in `tenant.yaml`:

```yaml
credentials:
  MEMORY_DATABASE_URL: memory-database.secret   # postgresql://vera_memory:...@db.example.com:5432/vera_memory?sslmode=verify-full
memory:
  database:
    url: MEMORY_DATABASE_URL
```

`sslmode=verify-full` checks the server's certificate and name against the public authorities, which is what a managed server takes. `require` encrypts and accepts whoever answers; with no `sslmode` the connection is encrypted only if the server offers it.

Then move the memory there (a new installation's is all but empty; the same command moves a full one):

```sh
veractl memory move --dry-run     # checks the server, the room and the role, changes nothing
veractl memory move               # stops the installation, copies, compares, switches, starts
```

The move switches only once every row of the copy is the same; a move that fails leaves the memory where it was and starts the installation on it. One that was killed (a power cut, Ctrl-C) leaves the installation serving nothing of it: running the move again finishes it, and running it with `memory.database` set back undoes it. Until then nothing renders, starts, updates or backs up the installation; the same holds for a restore that did not finish, until it is run again.

Taking `memory.database` out of `tenant.yaml` and running the move again brings the memory back. What was in the place it left stays there with everything in it, which erasing a person does not reach (the command ends by saying how to remove it), marked as left behind: it is older than the memory in use, so pointing the setting back at it is refused, and only a move goes back to it, with `--replace`. An update cannot be rolled back to a release that does not know the setting while the memory is outside: move it back first.

While it is outside:

- **Updates** that change Hindsight or its embedding model dump the database first, with Hindsight stopped, and load it back if they are undone.
- **Backups** hold the memory as before. Your provider's own backups and point-in-time history come on top.
- **If the database cannot be reached**, `up` leaves Hindsight as it is, says why and brings up the rest. `veractl doctor` has a `memory-database` row.
- **One installation per database.** The database is marked as this installation's, and a second installation pointed at it is refused. An installation reinstalled without its state takes it back after `DELETE FROM vera_installation;` on the database. Never run a copy of the state directory beside the original.

## Updating, rolling back and the version

An installation runs a release. An update puts the next release in place while the head keeps answering, and the installation goes back to the one it came from by itself when its own check fails.

```sh
./deploy/install/install.sh version --check   # what runs, what a rollback returns to, the newest release the registry offers
./deploy/install/install.sh update            # the newest release (or --to <version>); --dry-run says what it would do
./deploy/install/install.sh rollback          # back to the release the last update replaced
```

The same three are `veractl version`, `veractl update` and `veractl rollback` ([cli.md](cli.md)). In the Settings area, Updates (for `settings.write`) shows the running version, whether a newer one exists and the progress of an update, and has "Update" and "Go back". A release is the one thing an update takes: nothing is ever pulled by a tag that can move. `VERA_REGISTRY` (in `install.env`) says where releases come from.

### What an update changes for accounts that were given to services

The skills learner, project notes, `web_search` and `web_research` now run on the plan or key of the person they are for. A person with no account and no key of their own that can do the job gets no learning and no project notes, and their `web_search` and `web_research` answer with the reason. The holders `service:skills` and `service:research` are retired: they are no longer shown on an account, and an account that was given only to them is now given to nobody until an administrator gives it to people (Settings, Models and accounts). The account given to memory (`service:memory`) is unchanged. On an installation that pays by API key, a member needs a grant to a model that can do the job, or an agent whose own model can.

### What an update changes for memory

A person's own memory is now paid by that person: extraction, consolidation, mental models and the cleanup of their archive run on a model they may use and spend their plan or key, and are held while their plan is above 80% of a window (`docs/develop/servers/hindsight.md`, "Who pays for memory work"). The update recreates Hindsight's container once, to mount the request extension that does this; its data volume and its embedding model are untouched.

- **A plan given to the memory role.** That account now pays only for the group's archive. Each person, the owner included, needs an account of their own (or a key) that can do the job; until they have one their memory waits, and nothing of it is lost: give it to them in Settings, Models and accounts, which names who waits. An account given to the memory role and to nobody else does not pay for anyone's own archive.
- **A key.** Hindsight keeps calling the installation's provider for the group's archive, and the cleanup's merge and contradiction steps on that archive now run on the installation's key too (before, the gate had no key and skipped them), so they cost tokens. A member needs a grant to a model that can do the job (an administrator may use every key), or their memory waits. The `hindsight-relay` service now runs too, and the memory gate is given every provider's key.
- **Memory off.** Nothing changes.

What a person with nothing to pay with sees: what is queued (a retain that does not wait, consolidation) is kept and runs later, but what someone waits on is refused, not queued: a correction, an answer to a contradiction that stores a sentence, `sync_retain` and `reflect` change nothing and the agent says why. Settings lists who waits only among the people the tenant file names (the owner and each role's members): a member only by default who has nothing waits without being listed.

### What an update leaves of the coding work

An update never deletes the run records, worktrees and clones that earlier releases left (the run records are the only account of past assignments, and a deletion cannot be undone). While any of `home/.local/state/agent-pickup`, `home/projects` and `settings/github` exists, the update's log says so in one line, naming the command:

```sh
./deploy/install/install.sh coding-data                 # what is left, with sizes; changes nothing
./deploy/install/install.sh coding-data remove          # asks about an export of the run records, then for the word "delete"
./deploy/install/install.sh coding-data remove --yes    # no questions: exports to the default place, then deletes
```

Nothing removes them by itself, and a deletion without a person present is only ever the one that passed `--yes`. [cli.md](cli.md#coding-data) has the options.

### How an update keeps the head answering

Everything reaches the head at `127.0.0.1:3080`: the services, the proxy, a proxy of your own. 3080 is the **door**, `head-switch`, a Caddy pinned like the proxy, and the head itself listens on 3081. An update starts the release's head as a second container, `vera-librechat-next`, on 3082 beside the running one, and moves the door between them by reloading Caddy: a request already in flight finishes on the head that took it, and the next one goes to the other. In order (`src/install/update/plan.mjs`, `run.mjs`):

1. The release is read and refused if it is not newer, or if it reaches past a release that removes what an earlier one added (`from`). Its images are pulled by digest.
2. What the update changes is copied aside, to `<state>/update/previous/`: `install.env`, the head's image files and the product's files.
3. The product's files, `install.env` and the head image (the tenant's brand on the release's base) are put in place, the release's migrations that only add run, and everything is rendered again by the release's own code. A service whose image migrates its own data on start (OpenWA's `main.sqlite`, Hindsight's Postgres schema) is **copied aside first** when the release moves it to another image: it is stopped and its volume copied to `<volume>.pre-update` before the new image first starts. The service is down for the copy and the disk must hold the volume twice. A copy that cannot be made stops the update here. The same step holds when a release changes the **embedding model** Hindsight is rendered with and not its image: the vectors in the database belong to one model, and a server on another would answer every recall with the wrong memories without failing. Hindsight is stopped (after a check that the disk has twice the volume and a gigabyte free), its volume copied aside, every vector re-embedded in a container of the same image on the volume (`hindsight-admin reembed`, `src/install/update/reembed.mjs`), and only then do the services start, Hindsight on the new settings over vectors that match them. Memory is down for all of it (minutes: about 120 memories a second measured, so roughly 10 minutes for 70,000, in a container held to 3 GB), while the head keeps answering and a memory call fails and says so. The disk check is the first thing an update does, before any file is changed, so a refusal leaves the installation untouched. A re-embed that fails, or an update that is killed, keeps or puts back the copy like any other failed update (a run again does not copy the half-rewritten volume over it), and a rollback across one is refused like one across an image move. `veractl render` and `up` by hand refuse to configure a model other than the one the stamp (`hindsight-embedding.json`) names.
4. A volume of the project that exists **without the labels compose puts on a volume it makes** (`com.docker.compose.project`, `com.docker.compose.volume`) is made again with them (`src/install/update/volume-labels.mjs`). Compose labels what it creates, and the Settings service's Docker guard judges every verb on a volume by that label, so a volume made by hand (the WhatsApp and Telegram logins carried over at the cutover with `docker volume create` and a copy) made every `docker compose up` through Settings, a feature switch among them, fail with `volume vera_openwa-data was not made by this harness`; the engine cannot add a label to a volume that exists. For each such volume, in order: the containers that mount it stop; its files are copied to `<volume>.unlabelled` (labelled `com.vera.volume-backup`) and compared with it, file by file (type, mode, owner, size, checksum); only then are the containers removed (compose makes them again in the next step), the volume is removed, made again under the same name with the two labels, and the copy is put back and compared again. The volume is removed only after its copy was verified, and each phase is written to `<state>/update/volume-labels.json` before it is done, so an updater that dies anywhere, or a later run of the same update, finishes from where it was. Before anything is stopped the step checks that the disk has room for the copies (the volumes' size plus a tenth) and stops the update if it has not. A copy that cannot be made or does not match stops the update with the volume untouched. A run that finds an earlier run's copy compares it with the volume before removing anything: if the services ran on the volume since (so it holds newer data than the copy), the old copy is replaced by a new one made from the volume as it is, and a copy that has gone missing stops the step with the volume left alone. Whatever mounts a volume, a paused or restarting container included, is stopped before the copy goes back over it. The service is down for the copies and the disk must hold the volume twice more. The copy stays until the update stays (a failed update leaves it; the next run that stays removes it). A volume that has the labels, or does not exist yet, is not touched; a container of another project that mounts the volume stops the update before anything changes. A rollback never does this, and it is refused (nothing changed) while an update stopped in the middle of putting a volume back: `veractl update` finishes that first.
5. The services are replaced: a changed one is recreated, an unchanged one is left alone. Not the heads and not the door. The update waits, up to the health deadline (180 s), until every replaced service with a healthcheck is healthy.
6. Browsers are brought up on the release's browser image, one profile after another: every profile that is not whole on that image is started on it and waited for until Chrome answers. The deadline is the health deadline times how loaded the machine is, up to four times. A running browser is stopped first (its volumes stay); one a person holds the screen of is left as it is. A failure here is a failed update.
7. The next head starts beside the running one and must answer its page and its configuration. The agents and their tools are synced through it, then the head's roles are converged onto the tenant file (`sync-roles.mjs --write`), so a permission a release adds (such as `sharing`) is on with the update itself. A failed role sync fails the update before the door moves.
8. The door moves to it, and `veractl doctor` runs against the installation as it now is (again, after a pause, if a just-replaced service was still settling). **A failed check is a failed update**: the door goes back to the head that never stopped, the next head is removed, the files and services of the release it came from are put back, and the data is exactly as it was (a service copied aside in step 3, or a volume made again in step 4, is stopped and its volume put back from the copy before the older image is started). The update says `rolled-back`.
9. Only then is the head that was running let go. The update first asks it to end the long-lived connections every open page holds (inbox, browser panel, a task's log); each page opens them again on the head the door sends it to now, and the person notices nothing. A chat answer being written is not one of them: the update waits until no connection is established to it (a streaming answer finishes there; the cap is `--drain`, 600 s by default), then makes its container again from the release's image.
10. The door moves back to it and the next head goes.
11. Upgrading from a release that still ran coding agents: what it left of their services is removed (`src/install/update/retire-agents.mjs`): `dispatch`, `reap`, `docker-guard-agents` and `agents-probe` (compose does not remove a container its file no longer names), the networks `vera-agents` and `vera-agent-runs`, and the sockets left in the agents' socket directory. If `dispatch` is still there and a run is working, the update waits for it, up to 30 minutes, and then removes the services with it; the run's records and worktrees stay on disk. An installation that has none, and every update after the first, removes nothing. A rollback does not run this step.

### What cannot be run twice, and what an update does instead

| Part | Why it cannot be doubled | What an update does |
| --- | --- | --- |
| The head's scheduler | two heads would fire the same scheduled chat | the next head runs with `SCHEDULES_DISABLED=true` for the minutes it answers beside the other; creating or editing a schedule meanwhile is refused, and a schedule that fell due fires when the replaced head starts |
| The head's streams | a generation's state is in the memory of the process that runs it | the head that started an answer stays until its connections end (`--drain`); an answer longer than the cap is cut with the head |
| A browser profile's Chrome | one Chrome holds a profile's directory | the `browsers` step above brings each profile onto the new image, stopping a running one first |
| A screen handoff that is open | a WebSocket from the page through the head to the browser's display | the handoff itself lives in the escalation service and the browser container; the page reconnects through the new head with a new single-use ticket |
| The database, Hindsight, OpenWA, telegram-mcp | one data directory, or one login a second client unlinks | not replaced unless the release changes their image (or Hindsight's embedding model), and then in place: the head cannot reach its database for the seconds its container takes, and a memory call fails and says so |
| The door | it is what keeps the head answering | never replaced by an update; a release that moves its pin is applied by the next `veractl up` |

The first update of an installation made before the door existed puts the door up: the next head is proved beside the head that answers on 3080, then the head stops to give up the port and the door starts on it. That is the one gap an update has, about a second, once. A rollback to a release that predates the door says so and asks for `--allow-downtime`.

### Migrations only add

The release that runs now keeps working on whatever an update leaves, so a migration only **adds** (a column, a collection, an index, a file beside the old one) and is written to be run twice (`src/install/update/migrations.mjs`). The step that removes what an earlier release added is a later migration, in a release whose manifest says `from` that earlier release: `update` refuses to reach it from before. A rollback never migrates. The one value an update rewrites is a sealed one, which the Settings service moves to the tenant's own key as it starts ([servers/settings.md](../develop/servers/settings.md)): the release before reads it where it looks for any key, so a rollback needs no step for it.

### Rolling back

`veractl rollback` is an update to the release the last update replaced, done the same way (the same door, the same check), so the head keeps answering. The release it leaves becomes the one a second rollback returns to. Its images are on the machine: an update removes the images of the release two back, never the previous one's.

A rollback never restores a service's data, because what OpenWA and Hindsight kept since the update would be lost with it. So a rollback across a release that moved the image of one of them, or Hindsight's embedding model (`reembedded` in `release.json`), is **refused before anything is pulled or changed**, and says which release it cannot go back past and what moved: the newer image migrated the service's data when it started, and the older one does not read it. The way back is a backup taken before that update, or an update to a newer release.

### From Settings

An update replaces the services the Settings service runs in, so it does not run there. The service asks its Docker guard for one container of the installation's services image, named `vera-update-<16 hex>`, that runs `veractl update --from-settings` (or `rollback`) against the installation's root and outlives everything it restarts. The page follows the file it writes (`<state>/update/status.json`), never a connection, so the few seconds the Settings service itself restarts in are a quiet "Reconnecting". The guard accepts only the exact shape `src/install/update/helper.mjs` defines.

### Where it keeps its state

`<state>/update/` holds `release.json` (what runs: version, images, the head image, since when, and `pending` when something was not replaced), `previous/` (what a rollback restores), `status.json` (progress and a heartbeat; one with no heartbeat for three minutes is a dead updater and is shown as failed), `update.log`, `plan.json`, `migrations.json`, `data-copies.json` (the volumes copied aside while an update runs), `hindsight-embedding.json` (the embedding model the vectors in Hindsight's volume belong to: what decides whether an update re-embeds them, and what every render checks), `volume-labels.json` (the volumes made again to carry the compose labels, and how far each got) and `newest.json` (the last look at the registry). `<state>/head-switch/` is the door's configuration (`active` names the head it forwards to). A release is read over the registry's HTTP API with no daemon, which is how the Settings area looks for a newer one every six hours without being able to pull.

## Operating it

```sh
cd /srv/vera/admin/.local/state/vera/<id>
docker compose -f /srv/vera/product/deploy/compose/compose.yml --project-directory . --env-file compose.env ps
docker logs vera-escalation
docker exec -it vera-librechat sh        # the head
```

`veractl doctor --tenant <id>` proves the stack works: every enabled service is a running container, every header-auth server answers a real `tools/call`, the head answers through the proxy for the tenant's own name. The installer runs it last and fails if it fails. Changing a setting from the head runs `veractl apply`, the same render, sync and `up` the installer uses. To remove an installation: `docker compose ... down -v`, then delete the root.

### A lost identity key

The keys under `<root>/admin/.config/vera/identity/` are what the head and the services know each other by ([identity.md](../develop/identity.md)). Signing in does not depend on them; with one lost or wrong, pages and tools answer that the identity was refused, Settings included. Run, on the machine:

```sh
docker exec vera-settings node src/cli/bin/veractl.mjs up --tenant <id>
```

It makes the missing keys, starts again the services that were given one and rolls the head, so nothing else is to be done. If it, or `veractl doctor`, says that a key is a directory, a container was started while the key was missing: remove that directory with the `rmdir` it names, then run the command again. A backup holds only `<id>.key`; a restore makes the others.

### When somebody else's server is down

A server outside the installation (reached at an address that is not this machine, one of its containers, a server it hosts or its own domain) that does not answer (a network error, a timeout, a 5xx, a 408 or a 429) stops no update, `veractl up`, `apply` or settings change:

- each agent keeps the tools of it that its record in the head holds, else the last list a sync read; a tool never seen is not added, and what asks first is unchanged;
- the sync's lines, in the update's log too, say which server, why and since when; `veractl doctor` warns; Settings, Connectors and the installation's check say since when;
- with `features.settings` on, the Settings service asks the server again every five minutes and syncs by itself once it answers; with it off, the next `up`, `apply` or update reads the true list.

A scheduled run goes on without the server ([scheduling.md](../develop/scheduling.md), "A connector that does not answer"). Three things still fail, naming the server: a server of the installation's own, a refusal of the key (401 or 403), and the change that mounts a server for the first time while it does not answer, since there is no list to mount. A server each person signs in to is asked without their sign-in, so an outage that only a signed-in request sees is not told apart from an expired sign-in.

### The installation tells you when a part stops working

With `features.selfMonitor` on (`standard` and `full` turn it on; Settings, Features, "Tell me when something stops working"), the `self-monitor` service runs `veractl self-monitor` once a minute. Each pass asks what `veractl doctor` asks on this profile, with the same functions: every container the features enable is running and not unhealthy, the way in answers, and, every five minutes, every header-key server that declares a `healthcheck` answers a real `tools/call`, which is how a connector whose key expired is seen. On a compose installation it also reads the health of `hindsight-relay` and `memory-gate`.

What the owner is told, and when:

- **A break** that has lasted five minutes. Settings shows it after two failed checks; the phone waits. One part is named as a person calls it, with what does not work without it ("Pages is not working", "Published pages do not open."); the command and the technical reason stay in Settings.
- **Several at once** are one notification that names them. A part that breaks later replaces it and keeps the ones still down.
- **A change to the installation** is no break: an update, a rollback, `veractl up` or `apply`, a restore and a Settings job each say they are working (a file with a heartbeat under `<state>/maintenance/`), nothing is told meanwhile, and a failure counts from when the change ended. One that died stops beating after two minutes, and one that has run for three hours counts as stuck, so neither keeps the check quiet.
- **A recovery** pushes nothing: the notification is taken down once every part it named has passed twice.
- **A service that keeps restarting** is a break although it runs most times one looks: a container that started again by itself three times in ten minutes, until it has stayed up for five. One made anew, one that was stopped and one that started during a change are not counted.
- **A flap** never reaches the phone: one failed pass is nothing and recovery needs two.
- **A push that reached no device** is not marked as told and is tried again on the next pass. A tenant with no `access.ownerUserId` is told nothing.

The push does not go through the chat, because the head is one of the things that may be down. It opens `/settings?area=features`, where the panel at the top of the Features area shows the last result. The tenant loader refuses `features.selfMonitor` off the compose profile.

### The services

One Compose service per service of the product, behind a Compose profile of the same name, so the tenant's features decide what runs.

| Service | What it is |
| --- | --- |
| `api`, `mongodb` | the head and its database (always) |
| `head-switch` | the door at `127.0.0.1:3080`; forwards to the head on 3081, or to the next head while an update is checked |
| `proxy` | the ingress (`caddy`) |
| `escalation` | an agent's question, a gate, a handoff, the push to the phone |
| `browser-broker`, `docker-guard`, `browser-live` | starts a Chrome container per agent and the only Docker it may call; the live reader behind the head's browser panel |
| `websearch` | page reading, and a search for an agent whose model cannot search the web itself |
| `skills`, `watch`, `pages`, `routine-notify`, `artifacts` | the learning loop, URL and price watches, saved documents, notices of scheduled chats, the artifacts service |
| `projects` | the pages of each project (`features.projects`, `docs/develop/servers/projects.md`) |
| `code-reader` | read-only copies of the repositories projects link, on a volume of its own that no backup carries (`features.codeReader`, `docs/develop/servers/code-reader.md`) |
| `workspace`, `docker-guard-sandbox` | every person's files and the code an agent runs on them, and the only Docker that service may call: one container of the sandbox image per run (`docs/develop/servers/workspace.md`) |
| `sandbox-egress` | the way out of a run: one proxy per person on a Unix socket, public addresses only, which adds the keys a person's sandbox holds to the requests to their hosts; it listens on no port (`docs/develop/servers/workspace.md`, "Network") |
| `settings`, `docker-guard-settings`, `secrets-broker` | the Settings area's apply path and the only Docker it may call; the one reader of a machine key's value |
| `memory-gate`, `hindsight`, `hindsight-relay`, `memory-map` | the memory gate, Hindsight behind it, the model relay for a plan, and the layout of the memory map |
| `budget-guard` | the scheduled reading of every limit window (it never stops anything) |
| `self-monitor`, `docker-guard-monitor` | the installation's own check and the read-only Docker it asks which containers run |
| `activator`, `docker-guard-lazy` | the address of every request-only service (`websearch`, `pages`, `artifacts`, `browser-live`, `workspace` with `sandbox-egress` and `docker-guard-sandbox`): it starts one on its first request and stops it after an idle period, and the only Docker it may call (below) |
| `subscription-proxy` | each person's own Claude and ChatGPT plan, served to the head with no API key (`features.subscriptionProxy`, off by default) |
| `gws`, `gws-accounts`, `openwa`, `telegram-mcp`, `telegram-gate`, `telegram-login` | the servers the install hosts: Google Workspace, WhatsApp and Telegram (below) |
| `meilisearch` | search over conversation history (`features.meilisearch`) |

What a service runs, and with which environment, is `src/install/service-spec.mjs`, computed from the tenant with the same function the services read it with; a test fails when it and `deploy/compose/compose.yml` disagree. Every service is confined the same way: uid 1000, a read-only root filesystem with a tmpfs `/tmp`, no Linux capability, no privilege gain, the credentials and the tenant mounted read-only. [architecture.md](../develop/architecture.md#what-each-service-can-reach) draws the boundaries.

### Services that start on their first request

Seven containers only answer requests, so they are stopped while nobody uses them and started by the `activator` when the first request comes (`docs/develop/architecture.md`, "Request-only services start on their first request"): `websearch`, `pages`, `artifacts`, `browser-live`, and the workspace with `sandbox-egress` and `docker-guard-sandbox`. Their clients do not change: each address (`127.0.0.1:8320`, `8325`, `8327`, `8326`, `8330` unless the tenant file says otherwise) is the activator's, which starts the container, waits until it takes connections and joins the client to it. The first request after an idle period waits for the start: measured in a throwaway Docker proof with a group of three containers (two dependencies, one with a 30 s healthcheck interval), 2.0 to 2.3 s, and 6.1 s on an engine that does not honour a healthcheck's `start_interval`, where the dependency's health is waited for at most five seconds. The head's MCP client allows 30 s for a connection and `doctor` 10 s for a probe. The workspace's way out has `start_interval: 1s` for this reason.

- **How long they idle**: `VERA_LAZY_IDLE_MINUTES` in `install.env` (whole minutes, 15 by default; `0` never stops one, the same as before). It reaches the activator at the next `veractl up`.
- **After `up` or an update** every one of them runs, since `docker compose up -d` starts every service of the project; the activator stops each one when its idle period has passed.
- **`docker stats` and `docker ps`** show the idle ones as absent or exited: that is the design. `veractl doctor` and the installation's check read the activator's status (`GET http://127.0.0.1:8340/status`: `stopped`, `starting`, `running` or `failed` with a reason for each) and count a stopped service as healthy when it says `stopped`. A service whose last start failed, or an activator that does not answer, is a failure (`vera-pages: fail (container is exited: it did not start on its last request (...))`). `doctor`'s server checks ask the servers the tenant file names first, so the ones with a healthcheck are started by `doctor` itself.
- **A rollback** to a release from before the activator removes the activator and its guard before that release's services start, which listen on the addresses the activator held.

### Keeping the settings' history in the database

`VERA_SETTINGS_SOURCE=database` in `install.env`, then `veractl up`, keeps the revisions of the tenant file in the database instead of git; the file is then a copy that follows, and `veractl config import` is how an edit of yours comes in. Leave it unset (`file`) unless a second machine has to change the same settings. What switching keeps and what it does not is in [tenant settings](../develop/tenant-settings.md). The backup carries both.

### Finding queries that name no owner

Before Vera is shared by people who are strangers to each other, the head can say where a query of somebody's records names no owner. Add `VERA_OWNER_REPORT=true` to `install.env`, then run `veractl up`: it recreates the head, which writes one JSON line a place to `<data>/logs/owner-report.jsonl`, kept over a new container and an update. Nothing is refused and nothing else changes; a reported query costs the head a fraction of a millisecond more. Remove the line, or set it to `false`, and run `veractl up` to stop. A place is listed once each time the head starts, so sort the file and drop the duplicates.  What the report does not see is in [identity](../develop/identity.md#queries-that-name-no-owner): an empty file is not proof.

### Refusing queries that name no owner

`VERA_OWNER_REFUSE=true` in `install.env`, then `veractl up`, makes the head refuse such a query instead of only saying it ([identity](../develop/identity.md#refusing-them)). Off unless set. Somebody who meets one is told that Vera stopped the operation and that nothing of theirs was lost; `owner-report.jsonl` holds the place, marked `refused`, the head's log an error, and `veractl doctor` warns. To go back, remove the line or set it to `false` and run `veractl up`. Nothing needs migrating; [identity](../develop/identity.md#refusing-them) says what a refusal can leave half done and what to check.

### Servers the install hosts

A tenant's server is an address the head calls (`transport.url`) or a command it runs (`stdio`). On a box that is only Docker, neither may belong to the machine underneath, so every server kind has an in-install form:

| A server that is | In the install | Where it lives |
| --- | --- | --- |
| one Google account | `hosted: { kind: google-workspace, clientFile: <file> }`; the url keeps its port | `gws-accounts`, one process per account, stores in `data/gws-accounts/<server name>/` |
| a database MCP server | the same command under `/app/mcp/node_modules/...` | the head's image: the overlay build installs it from `deploy/overlay/mcp/package-lock.json` |
| `npx -y <package>` | the package at an exact version, which the tenant file requires | the head's image: the overlay build fetches each pinned package once (`deploy/overlay/mcp/warm-npx.mjs`) |
| a browser mount through the browser guard | the same command; the guard is in the head's image | the head's image |
| WhatsApp | `hosted: { kind: openwa, account }` and an `owner` on each person's server | `openwa`, each person's login in the volume `openwa-data` |
| Telegram | `hosted: { kind: telegram, account, apiIdFile, apiHashFile }` and an `owner` | `telegram-mcp` and `telegram-gate`, each person's login in its own directory of `telegram-data` |

A `hosted` server turns its container's Compose profile on at render, and `veractl render` writes the files that container reads under the state directory. Every file a hosted server names is a name under the credential root, never a path. Nothing here is on by default.

Each person links their own WhatsApp or Telegram from the Connections page, not in a terminal: WhatsApp with a QR code the head shows, Telegram with the phone number, the code Telegram sends and the two-step password if the account has one. The first Telegram account needs the API id and hash of the installation's own Telegram application (my.telegram.org/apps; the product ships none), which an administrator enters once. A Google account is added in Settings, Connectors, Add a connector ([servers/gws.md](../develop/servers/gws.md)).

**`veractl doctor` fails an install whose server names the box**: `install-server <name>: fail (...)` for a `streamable-http` url or a `stdio` command that names a loopback port nothing of the project serves, an address of the machine's own network, a path of the home or any path outside the head's image. A vendor's own address (`https://mcp.linear.app`) is not judged.
