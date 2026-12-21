# File storage: what the head does with S3

Where the head keeps the files of its people (uploads, pictures, avatars, what a tool hands back), what happens when that is an S3 bucket instead of the host, and what a `storage.files` block has to say so that it works. Nothing here is a setting yet: the findings come from the spike LOR-1482, the block is built by LOR-1483, and a sentence below that says "measured" names a request that was made.

## Where files are today

Nothing renders `fileStrategy`, so every installation runs upstream's `local` strategy: pictures and avatars under `<data>/images` (mounted at `/app/client/public/images`), documents under `<data>/uploads` (`/app/uploads`), both in `deploy/compose/compose.yml` and in `veractl backup` (`src/install/backup/sources.mjs`). The workspace's file area, artifacts, Mongo and Hindsight are other services' own state and are not file strategy at all.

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
- The head re-signs a stored URL only where a route calls `refreshS3Url` or `refreshS3FileUrls`: `GET /api/files` (on every call, because the URL expires within the refresh buffer of an hour), `GET /api/user` (**only when `fileStrategy` itself is `s3`**, `UserController.js`), and `GET /api/agents` and `GET /api/agents/:id`. `GET /api/messages/:conversationId` and the `modelSpecs` of `librechat.yaml` are not among them.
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

1. `s3` as upstream ships it cannot be the default for a head that shows pictures tools made: every generated picture and every chart is saved into the message with a link that is dead two minutes later, and the same is true of an older chat's composer picture. A longer expiry only postpones it (twelve hours worked in the test, seven days is the ceiling) and puts a bearer link in every stored message.
2. What works, measured, is **re-signing the stored links of a message's `files` and `attachments` whenever the messages are read**, as the head already does for the file list and the avatars. Prototype (not committed): in the `GET /api/messages/:conversationId` handler, after `previewToolCalls(messages)`:

   ```js
   const { refreshS3Url } = require('@librechat/api');
   const resign = (list) =>
     Promise.all((list ?? []).map(async (f) =>
       f?.source === 's3' && f.filepath ? { ...f, filepath: await refreshS3Url(f) } : f));
   const out = await Promise.all(messages.map(async (m) => ({
     ...m,
     ...(m.files ? { files: await resign(m.files) } : {}),
     ...(m.attachments ? { attachments: await resign(m.attachments) } : {}),
   })));
   ```

   With it and the default 120 s expiry, a conversation whose stored links had expired ten minutes earlier opened with every picture drawn (before and after in the pull request of this spike). The links have to live only until the browser has fetched them, so `S3_URL_EXPIRY_SECONDS` can be short; the block below defaults it to an hour, which is also about the life of a pod's role credentials, and a person who keeps a tab for longer keeps the pictures the browser already loaded. `needsRefresh` already treats a URL as stale when it expires within an hour, so every read re-signs, which is local work.
3. A voice's avatar must stay on the host: `fileStrategies.avatar: local`. It is a brand asset the tenant owns and not a person's file, and its path is written into the static `librechat.yaml`. A person's own avatar can follow the rest.
4. The block has to set `fileStrategy: s3` and not only `fileStrategies`, or a person's avatar is never re-signed (table, user avatar).
5. A document needs nothing: it is opened through the head, and a shared chat's files already stream through the head.

## The block LOR-1483 needs

```yaml
storage:
  files:
    kind: s3                  # local (the default) or s3; absent means local
    bucket: acme-vera-files
    region: eu-central-1
    endpoint: https://minio.example.com   # optional: another S3-compatible store; absent means AWS
    forcePathStyle: true                  # optional: MinIO and most compatible stores
    urlExpirySeconds: 3600    # optional, 900 to 604800: how long a signed link lives
    types:                    # optional: a type that stays elsewhere
      avatar: local           # the default under kind: s3; a voice's avatar never moves
    credentials:              # optional, both or neither; absent means the instance or pod role
      accessKeyId: FILES_S3_ACCESS_KEY_ID        # names in the tenant's own `credentials:` map
      secretAccessKey: FILES_S3_SECRET_ACCESS_KEY
```

Rendered:

- `librechat.yaml`: `fileStrategy: s3` and `fileStrategies: { default: s3, avatar: local, … }` (`image`, `document`, `avatar` and `skills` are the keys upstream knows).
- The head's env: `AWS_BUCKET_NAME`, `AWS_REGION`, `AWS_ENDPOINT_URL`, `AWS_FORCE_PATH_STYLE`, `S3_URL_EXPIRY_SECONDS`, and the two keys into `secrets.env` when `credentials` is set. With `credentials` absent the head's AWS SDK finds the role itself.
- `kind: local` (or no block) renders exactly what is rendered today.

The fork has to change in one place for it to work, the re-sign on read above, as a product patch like any other (`docs/fork.md`); the voice avatar stays out of the bucket by the `avatar: local` the block renders.

What stays on the host whichever kind is chosen: `/app/uploads` is still the place every upload is written to first (`multer.js`, `uploads/temp/<user>`), so the volume stays; the workspace's files, artifacts, Mongo and Hindsight are not file strategy; `veractl backup` copies `images` and `uploads` and **not the bucket**, so a restore brings the records back and not the objects. The bucket's own versioning or replication is the operator's backup, and a restored database pointing at a bucket that lost objects shows broken files.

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

## Not proven by this spike

The AWS-only behaviours (Block Public Access, SSE-KMS, role credentials from IMDS or a service account, virtual-hosted URLs), CloudFront, a day's wait, and who may open a shared chat once #213's named people are involved (the file route it uses is the one measured, and it answered 200 for the signed-in person and 401 without a session). The Settings area for the block, its restart class and its translations belong to LOR-1483.
