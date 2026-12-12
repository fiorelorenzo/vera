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
