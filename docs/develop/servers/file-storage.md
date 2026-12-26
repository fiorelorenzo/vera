# File storage: S3 and Azure Blob

Where the head keeps the files of its people (uploads, pictures, avatars, what a tool hands back), what happens when that is an S3 bucket instead of the host, and the `storage.files` block of `tenant.yaml` that moves them. The findings come from the spike LOR-1482 and the block was built on them (LOR-1483); a sentence below that says "measured" names a request that was made.

## Where files are today

Without a `storage.files` block (or with `kind: local`) the head runs upstream's `local` strategy: pictures and avatars under `<data>/images` (mounted at `/app/client/public/images`), documents under `<data>/uploads` (`/app/uploads`), both in `deploy/compose/compose.yml` and in `veractl backup` (`src/install/backup/sources.mjs`). The workspace's file area, artifacts, Mongo and Hindsight are other services' own state and are not file strategy at all.

A local picture is served at `/images/<owner id>/<file>` and only to a signed-in session: the request is authorised from the `refreshToken` cookie (`secureImageLinks` is on unless the config turns it off), so an `<img>` tag works and nothing expires. Measured with the head on the local strategy:

| Request to `/images/<owner>/…` | Answer |
|---|---|
| no cookie | 401 |
| the owner's cookie, a picture or an avatar | 200 |
| another person's cookie, a picture of the owner | 403 |
| another person's cookie, the owner's user avatar | 200 (a user avatar is visible to every signed-in person) |
| another person's cookie, an agent avatar of an agent they cannot open | 403 |

## What the S3 strategy hands to a browser

`fileStrategy: s3` stores each file as an object `images/<user id>/<id>__<name>`, `uploads/<user id>/…` or `avatars/<user id>/…`, with no prefix for the installation (one bucket per installation). The file record's `filepath`, and the `filepath` the head copies into a message, an attachment, a user's `avatar` and an agent's `avatar`, is a **presigned GET URL on the bucket's endpoint**:

- It is signed in the head, locally, with whatever credentials the head holds, so signing costs no call to S3. It lives `S3_URL_EXPIRY_SECONDS` seconds: **120 by default**, at most 604800 (seven days, the limit of the signature scheme, enforced in `s3Config.ts`).
- The browser fetches it from the bucket's endpoint, not from the head. The endpoint has to be reachable from the person's device and has to be `https` when the head is: an `http` endpoint under an `https` head is mixed content.
- The URL is a bearer link: whoever holds it can read the object until it expires, with no session.
- The head re-signs a stored URL only where a route calls `refreshS3Url` or `refreshS3FileUrls`: `GET /api/files` (on every call, because the URL expires within the refresh buffer of an hour), `GET /api/user` (**only when `fileStrategy` itself is `s3`**, `UserController.js`), and `GET /api/agents` and `GET /api/agents/:id`. `GET /api/messages/:conversationId` and the `modelSpecs` of `librechat.yaml` are not among them (upstream; this product's fork adds the messages, below).
- A document is not opened through its stored URL: the chip asks `GET /api/files/download-url/<owner>/<file id>` (the file's access check runs there) and opens the fresh URL it gets.
- A file of a shared chat is not opened through a presigned URL either: the share route streams it from the bucket through the head (`/api/share/<share id>/files/<file id>`).

## What was measured

Method: the head's own image (the fork's tree at `835e9109`; the fork has changed since, in sharing by name, changing an address and Settings, and `git diff` over its file routes, `api/server/services/Files`, `packages/api/src/storage`, the user and agent controllers and the messages route is empty) on a real MinIO (`RELEASE.2026-12-21`), a bucket with versioning on and an IAM user that holds only the policy below, Mongo 8, two people, and a real Chromium. Files were put in with the head's own routes (`POST /api/files`, `/api/files/images`, `/api/files/images/avatar`, `/api/files/images/agents/<id>/avatar`) and with the functions a tool run calls (`saveBase64Image` for a generated image, `storeFile` for what `workspace_send_to_chat` and `fileLinks` store), then conversations holding them were opened in the browser after the links had expired. A picture counts as rendering when the `<img>` element decoded it.

| File | `local` | `s3`, defaults (120 s) | `s3`, 12 h expiry | `s3` with stored URLs re-signed on read |
|---|---|---|---|---|
| Picture attached or pasted in the composer (`files` of the user's message) | renders | **breaks** when an older chat is opened from a tab that has been open for more than two minutes; renders on a fresh page load, which refreshes the file list the message is matched against | renders | renders |
| Document upload (text, PDF, 12 MB through multipart) | stored, download 200 for the owner, 403 for another person | same, and the chip still opens after the stored URL expired: it asks the head for a fresh one | same | same |
| Picture a built-in tool generated (`attachments` of the answer) | renders | **breaks** (stored URL expired: `AccessDenied`, "Request has expired") | renders | renders |
| Picture the sandbox or workspace sent to the chat (a chart, #185) | renders | **breaks**, same cause | renders | renders |
| Document a tool handed back (`attachments`, `storeFile`) | chip opens | chip opens, through `download-url` | chip opens | chip opens |
| User avatar | renders | renders, re-signed by `GET /api/user`; **403 after two minutes when only `fileStrategies` is set** (`fileStrategy` left at its default `local`), because that refresh is keyed on `fileStrategy` | same | same |
| Agent avatar set by hand | renders | renders, re-signed by `GET /api/agents` and `/api/agents/:id` | renders | renders |
| A voice's avatar in the picker (`modelSpecs[].iconURL`) | renders | **breaks**: `sync-agents.mjs` writes the avatar's `filepath` into `librechat.yaml`, a presigned URL that answered 200 when written and 403 two and a half minutes later | breaks after twelve hours | breaks (not a message, so nothing re-signs it) |
| A file of a shared chat, opened by a person the chat is shared with | renders | renders, streamed through the head: 200 for the signed-in person, 401 without a session, no presigned URL involved | same | same |

What the table does not say in a cell:

- **Another person.** The head hands out no URL for a file the person may not open: `download-url` answers 403, the streamed download 403, an anonymous request to the object's key and to the bucket's listing 403. A leaked presigned URL opens for any holder until it expires (measured: the same URL answered 200 to a request with no credentials). On local, nothing is a bearer link.
- **Credentials.** A URL signed with temporary credentials stops at the credentials' own expiry, not at the `X-Amz-Expires` it carries: an STS session of 900 s signed a URL for 3600 s, and the URL answered 200 at once and 403 (`InvalidAccessKeyId`, on MinIO) after the 900 s. Under an instance or pod role the effective lifetime is therefore the credentials' remaining life, which is a few hours at best.
- **After a day.** Not waited for. The mechanism was measured twice (a 120 s URL after 120 s, a 3600 s URL after the 900 s of its credentials): a day-old stored URL is dead for any expiry shorter than a day, so only re-signing makes a day-old message render, and the 12 h column is dead after a night.
- **CORS.** Not needed to draw a picture. With the bucket's CORS set to another origin the pictures rendered and the lightbox's Download button fell back from `fetch` to a plain link and still saved the file (console: `Download failed`); only the lightbox's file size is lost. It is lost on S3 whatever the CORS rule says: the lightbox sizes the picture with a `HEAD` request and a GET-presigned URL answers `HEAD` with 403 (the lightbox showed "0 Bytes" with the rule open).
- **Content type.** The head stores a picture without a type, so the endpoint serves it as `application/octet-stream`. `<img>` does not mind; opening the URL in a tab downloads it.
- **Large files.** A 12 MB upload (multipart) succeeded under the policy below.
- **Deleting.** With versioning on, the head's delete leaves the previous version behind a delete marker (`mc ls --versions` showed both): a deleted file stays recoverable, and stays stored, until a lifecycle rule expires noncurrent versions.
- **CloudFront.** Not run: it needs a distribution, a key pair and a cookie domain shared with the head, which MinIO cannot stand in for. From the code it is the only upstream mode whose image URLs do not expire (a stable CDN URL plus signed cookies, `imageSigning: cookies`, `requireSignedAccess`), and it only fits an installation whose bucket is on AWS and whose head shares a parent domain with the CDN name.

## What the answer is

1. `s3` as upstream ships it cannot hold a head that shows pictures tools made: every generated picture and every chart is saved into the message with a link that is dead two minutes later, and the same is true of an older chat's composer picture. A longer expiry only postpones it (twelve hours worked in the test, seven days is the ceiling) and puts a bearer link in every stored message.
2. What works, measured, is **giving the files of a message a fresh link whenever the person's own messages are read**, as the head already does for the file list and the avatars. A conversation whose stored links had expired ten minutes earlier opened with every picture drawn, with the default 120 s expiry (before and after in the pull request of the spike). The fork does it in `api/server/services/tenantFileLinks.js`, called by the message routes (`GET /api/messages/<conversation>`, the cursor read and the read of one message).
3. **The link is a bearer URL, so it is short and it is made only where the person has been checked.** A presigned link outlives a revoked share or a person removed after it was made, for as long as it lives, and no check of the head can take it back. Two things follow:
   - The default life is **10 minutes** (`urlExpirySeconds`, 300 to 604800). A new link is made on every read, so the life only has to cover the time between the read and the browser fetching the picture, and a picture the browser has fetched stays in its cache (measured: an already open tab kept its pictures past the 120 s). Under an instance or pod role the credentials only ever shorten it further (measured: a link signed for an hour stopped at the 900 s of its credentials). A tenant that wants a longer life, for a tab left open on a slow link, raises it and takes the longer window with it.
   - The fork re-signs only on the routes that read **the requester's own messages**, and refuses a person whose access ended, a person who is not signed in, and any file whose key does not carry the requester's user id (`<kind>/<user id>/<name>`, whatever the kind). A shared chat is not one of them: its files are streamed by the head through the share route (and `?direct=true`, which upstream answers with a redirect to a signed link, is not honoured there with the tenant layer active: `share.js`), so a revoked share, or an owner who lost access or the right to share, answers "not found" before anything is read and never gets a link. The specs: `share.spec.js` (`?direct=true` is streamed), `tenantFileLinks.spec.js` (an ended person, a file of someone else, no signed-in person, the layer inactive), `messages-file-links.spec.js` (the routes, an ended person) and `share.spec.js` (a revoked share and a shared chat's files get no link).
4. A voice's avatar stays on the host (`fileStrategies.avatar: local`, not a choice): it is a brand asset the tenant owns and not a person's file, and its path is written into the static `librechat.yaml`. So does every other avatar a person uploads.
5. The head gets `fileStrategy: s3` as well as `fileStrategies`, or a person's avatar is never re-signed (table, user avatar).
6. A document needs nothing more: it is opened through the head, and a shared chat's files already stream through the head.

## Putting the files in a bucket

```yaml
storage:
  files:
    kind: s3                  # local (the default) or s3; absent means local
    bucket: acme-vera-files
    region: eu-central-1
    endpoint: https://minio.example.com   # optional: another S3-compatible store; absent means AWS
    forcePathStyle: true                  # optional: MinIO and most compatible stores
    urlExpirySeconds: 600     # optional, 300 to 604800: how long a signed link lives (600 unless set)
    types:                    # optional: a kind of file (image, document, skills) that stays on the host, or goes to the bucket
      image: local            # whatever `kind` says
    credentials:              # optional, both or neither; absent means the instance or pod role
      accessKeyId: FILES_S3_ACCESS_KEY_ID        # names in the tenant's own `credentials:` map
      secretAccessKey: FILES_S3_SECRET_ACCESS_KEY
```

The field list is `docs/self-host/tenants.md`, "`storage`"; the loader refuses a bucket with no name or region, any bucket field with `kind: local`, an `endpoint` that is not an origin (and an `http` one that is not on this machine: a signed `http` link on an `https` head is mixed content), a key that names an entry `credentials` does not have, and a key for a tenant with a bedrock provider (that installation keeps every static AWS key out of the head and uses the instance role, `doctor`'s `aws-static-key` row).

What a render writes:

- `librechat.yaml`: `fileStrategy: s3` and `fileStrategies: { default: s3, avatar: local, … }` with the `types` on top. Nothing for `kind: local` or no block: the render is what it was.
- The head's environment (`librechat.env`): `AWS_BUCKET_NAME`, `AWS_REGION`, `S3_URL_EXPIRY_SECONDS`, and `S3_ENDPOINT_URL` and `AWS_FORCE_PATH_STYLE` when set. The store's address is never `AWS_ENDPOINT_URL`: that is the AWS SDK's own variable, which every AWS client of the head follows, Bedrock's included, so it would send a bedrock tenant's model calls to the bucket's store. The fork's S3 client reads `S3_ENDPOINT_URL` first (`cdn/s3.ts`, `storage/s3/s3Config.ts`) and `AWS_ENDPOINT_URL` only when that is not set.
- `secrets.env` (0600): the two entries of `credentials`, once, as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. Without `credentials` the head's AWS SDK finds the instance or pod role itself.

The block is changed in Settings, under Storage, by the installation's owner (below), or by editing the tenant file and running `veractl up` (the head is recreated, class `render`).

What `types` does not reach: some places read the strategy `kind` itself and not the per-kind one, so with `kind: s3` they go to the bucket even when `types` keeps their kind on the host: the code interpreter's outputs and `convertImage` (Vera runs no code interpreter: `interface.runCode` is off), a non-agent upload (`processFileUpload`), the assistants' picture lookup, and the avatar a company sign-in brings from the provider (it is stored in the bucket and re-signed by `GET /api/user`; an avatar a person uploads, and a voice's, stay on the host). The head's guard in `UserController.js` re-signs only a link, never a host path, so a person's host avatar is left as it is.

What stays on the host whichever kind is chosen: `/app/uploads` is still the place every upload is written to first (`multer.js`, `uploads/temp/<user>`), so the volume stays; a voice's avatar; the workspace's files, artifacts, Mongo and Hindsight are not file strategy; and **`veractl backup` copies `images` and `uploads` and not the bucket**, so a restore brings the records back and not the objects. The bucket's own versioning or replication is the operator's backup, and a restored database pointing at a bucket that lost objects shows broken files.

### Moving the files an installation already has

Each file record keeps the source it was saved with, so setting `storage.files` moves nothing: the old files are still read from the disk. After `veractl up` has put the bucket in place:

```sh
./deploy/install/install.sh files migrate --dry-run   # how many would move
./deploy/install/install.sh files migrate
```

The command runs inside the head (`config/tenant-files-migrate.js`). For each file, skill file and shared-link copy of a file still on the host whose kind now goes to the bucket it writes the object under the key the head itself would use (`images/<user id>/<name>`, `uploads/<user id>/<name>`), compares the size the bucket reports with the file's, rewrites the copies of the path that messages and shared links carry, then the record. A file that fails is listed and left as it was; the command can be run again after it stops, and it removes nothing from the disk. Kinds that `types` keeps on the host stay, and so do avatars. The copy on the disk stays, and deleting a moved file in the chat deletes the bucket object only. Keep the folders until a run reports no failure and the files open in the chat, in your skills and in your shared links; after a backup you may then remove the copies from `<data>/uploads` and `<data>/images`, except the avatars in `images`.

## Azure Blob

```yaml
storage:
  files:
    kind: azure-blob
    account: acmefiles          # reached with the machine's Managed Identity
    container: files            # optional, `files` unless set
    # connectionString: FILES_AZURE_CONNECTION_STRING   # instead of `account`: a name in the tenant's `credentials:` map
    types: { image: local }     # optional, as with a bucket
```

The container is private. The head creates it so when it is missing; **an existing container keeps the access it has**, so one that was public stays readable by anyone until the operator sets it to private (the head never changes a container's access). Upstream stores a blob's own URL, which only a public container answers, so a private one showed broken pictures. The head records each file under a path of its own instead, `/images/<user id>/<name>` or `/uploads/<user id>/<name>`, and reads it from the container itself: a picture or an avatar by `/images/…`, behind the same check of who is asking as a file on the host (the table above), and a document by the download route. No link is signed, so nothing expires or outlives a revoked access, a picture in an old chat renders, and Managed Identity needs no delegation key. The bytes go through the head, which is the price against a bucket, whose pictures the browser fetches from the store.

What a render writes: `librechat.yaml` gets `fileStrategy: azure_blob` and `fileStrategies` (a voice's avatar stays `local`), `librechat.env` gets `AZURE_STORAGE_PUBLIC_ACCESS=false`, `AZURE_CONTAINER_NAME` and, with `account`, `AZURE_STORAGE_ACCOUNT_NAME`; with `connectionString` the value is in `secrets.env` as `AZURE_STORAGE_CONNECTION_STRING`. The identity needs the role **Storage Blob Data Contributor** on the account or the container; the head creates the container private when it is missing.

`veractl backup` does not carry what is in the container, and a restore says so: the account's redundancy and soft delete are the operator's backup. `files migrate` moves to a bucket only: an installation that switches to Azure keeps reading its old files from the disk, and only new ones go to the container. A tenant that already used Azure through a `librechat.yaml` of its own with a public container keeps the URLs it recorded, which the head still reads for a download.

Proven against Azurite, a local double of Blob Storage, with public access off: a picture uploaded through the head's Azure strategy answered 200 with its bytes through `/images`, a document came back through the download stream, and an unsigned request to the blob and to the container's listing answered 403. Not proven: a real account, Managed Identity, and a browser.

A merge of upstream must keep the `TENANT-ONLY` lines here too: `Files/Azure/tenantPrivate.js` and its spec, the private branches of `Files/Azure/crud.js`, the middleware in `routes/static.js`, the head path in `packages/api/src/storage/ownedBlobDelete.ts` and the relative base in `packages/api/src/skills/reservation.ts`.

## From Settings

The Storage area shows where the files are and how many there are. The owner chooses the kind, the bucket or container, the region, the address of a compatible service (which also sets `forcePathStyle`), the credential (a key or connection string kept in the vault, or the machine's role or identity) and, per kind of file, the bucket or the server, tests it, and saves with the Settings save bar; the change is in History. Whoever else reads settings sees where the files are and nothing to change.

The key is stored under `FILES_S3_ACCESS_KEY_ID`, `FILES_S3_SECRET_ACCESS_KEY` or `FILES_AZURE_CONNECTION_STRING` in `credentials`. The page shows the access key id's first and last four characters and never a secret. A change may name no other credential for the store, since its value would be sent to the store's address.

Once a store holds files (file and skill file records, avatars aside, which the head counts and sends with the request) its kind, bucket, service address, account and container stay, by change and by undo; the region, the key and the per-kind choice can still change. A new Azure connection string, or a change between it and Managed Identity, must reach the same storage account and blob address; an `http` address in one is accepted only for a store on this machine. An installation with files on its own disk is refused too: moving them is `veractl files migrate`, above, after the block is set in the tenant file. How long a signed link lives stays in the tenant file.

## Testing the store

The button in Settings and the `file-storage` row of `veractl doctor` run the same probe (`src/install/files-probe.mjs`). It writes a small object under `vera-probe/`, reads it back (through a signed link for S3; with the key, connection string or identity for Azure, where the head signs no link), checks that a request with no credential is refused, and deletes it. A missing Azure container is created, private, as the head would. A failure names the permission (`s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, or the role Storage Blob Data Contributor) and no key is printed. It asks nothing about `ListBucket`, multipart uploads or encryption keys.

## The bucket and its policy

What the head asks of S3 (the SDK calls in `packages/api/src/storage/s3/crud.ts`) is `GetObject`, `PutObject`, `DeleteObject`, `HeadObject` and the multipart calls. The policy below is the one the measurements ran under (MinIO's policy engine, which follows the AWS grammar); it was not evaluated by AWS itself:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ObjectsOfTheHead",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
      "Resource": "arn:aws:s3:::BUCKET/*"
    },
    {
      "Sid": "TheBucketItself",
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetBucketLocation"],
      "Resource": "arn:aws:s3:::BUCKET"
    }
  ]
}
```

With it the head uploaded (12 MB through multipart included), signed, downloaded and deleted, and the same keys could not read or list another bucket. The bucket's settings:

- **Block Public Access**: all four on. Nothing the head does needs a public object; measured on MinIO, an unsigned request to an object or to the bucket's listing is 403. Not measurable on MinIO as the AWS setting.
- **Versioning**: on is a safe default for a bucket of people's files, with a lifecycle rule that expires noncurrent versions after a period the operator chooses (a delete otherwise stays stored).
- **Encryption**: default SSE-S3 needs nothing from the head. SSE-KMS adds `kms:GenerateDataKey` and `kms:Decrypt` on the key to the head's role. Not run (MinIO needs a KMS server for either).
- **CORS**: optional, a rule for `GET` and `HEAD` from the head's origin; without it the lightbox loses its file size and nothing else (above).
- **Lifecycle**: a rule that aborts incomplete multipart uploads after a few days, and one that expires noncurrent versions.

## Not proven

The AWS-only behaviours (Block Public Access, SSE-KMS, role credentials from IMDS or a service account, virtual-hosted URLs), CloudFront, a day's wait, and who may open a shared chat under #213's named people against a real bucket (the file route it uses was measured, and the share specs cover a revoked share and an owner who lost access). The proof of the block itself, `kind: s3` rendered and run against MinIO, is in the pull request of LOR-1483.

## A merge of upstream must keep

The fork's lines for the bucket, each marked `TENANT-ONLY`: `api/server/services/tenantFileLinks.js` and its two specs; in `api/server/routes/messages.js` the import and the four reads that call `resignMessageFiles` (the conversation read, the cursor read in its two branches, the read of one message); in `api/server/controllers/UserController.js` the `isBucketLink` guard on the avatar refresh; in `api/server/routes/share.js` the `!tenantActive()` on `?direct=true`; in `packages/api/src/cdn/s3.ts` and `packages/api/src/storage/s3/s3Config.ts` the `S3_ENDPOINT_URL` read; and the `share.spec.js`, `UserController.spec.js` and `s3.test.ts` cases that pin them. `git grep TENANT-ONLY` finds them.
