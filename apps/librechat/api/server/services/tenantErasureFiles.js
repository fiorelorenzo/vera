/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Erasing a person").
 *
 * The files kept under a person's own folder, on disk and in an S3 bucket or an Azure container: their uploads, pictures and
 * avatars, which the cascade removes only where a file record names them (an avatar has none). An avatar of an agent that stays with
 * other people is kept: it is the agent's. A person's export reads the same folders (`createFileReader`), so what one removes the
 * other gives.
 */
const { createReadStream } = require('fs');
const fs = require('fs/promises');
const path = require('path');

const BASES = ['images', 'avatars', 'uploads'];
/** The private prefixes S3 keys may start with (`storage/constants.ts`). */
const INLINE = ['', 'i/', 'a/'];

/** Whether one of the kept references names this file: a local path or a URL ending in it. */
const isKept = (kept, userId, name) =>
  kept.some((reference) =>
    decodeURIComponent(reference).split('?')[0].endsWith(`${userId}/${name}`),
  );

async function listDir(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

/** Every regular file under `folder`, as `{ name, ref }` with names relative to it. */
async function walk(folder, prefix = '') {
  const found = [];
  for (const entry of await listDir(folder)) {
    const ref = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await walk(ref, `${prefix}${entry.name}/`)));
    } else if (entry.isFile()) {
      found.push({ name: `${prefix}${entry.name}`, ref });
    }
  }
  return found;
}

function localStore({ images, uploads }) {
  const folders = (userId) => [
    path.join(images, userId),
    path.join(uploads, userId),
    path.join(uploads, 'temp', userId),
  ];
  return {
    /** What is theirs to take with them: the uploads and pictures, not the upload in progress. */
    async files(userId) {
      const found = [];
      for (const [base, folder] of [
        ['pictures', path.join(images, userId)],
        ['uploads', path.join(uploads, userId)],
      ]) {
        for (const { name, ref } of await walk(folder)) {
          found.push({ name, base, open: async () => createReadStream(ref) });
        }
      }
      return found;
    },
    async list(userId) {
      const found = [];
      for (const folder of folders(userId)) {
        for (const entry of await listDir(folder)) {
          found.push({ name: entry.name, ref: path.join(folder, entry.name) });
        }
      }
      return found;
    },
    remove: (ref) => fs.rm(ref, { recursive: true, force: true }),
    /** A folder left empty goes too. */
    async tidy(userId) {
      for (const folder of folders(userId)) {
        await fs.rmdir(folder).catch((error) => {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') {
            throw error;
          }
        });
      }
    },
  };
}

function s3Store(env) {
  if (!env.AWS_BUCKET_NAME) {
    return null;
  }
  const connect = () => {
    const client = require('@librechat/api').initializeS3();
    if (!client) {
      throw new Error('storage_off');
    }
    return client;
  };
  const prefixes = (userId, tenantId) => {
    const regions = ['', ...(env.AWS_REGION ? [`r/${env.AWS_REGION}/`] : [])];
    const tenants = ['', ...(tenantId ? [`t/${tenantId}/`] : [])];
    return INLINE.flatMap((inline) =>
      regions.flatMap((region) =>
        tenants.flatMap((tenant) =>
          BASES.map((base) => `${inline}${region}${tenant}${base}/${userId}/`),
        ),
      ),
    );
  };
  return {
    async list(userId, tenantId) {
      const { ListObjectsV2Command } = require('@aws-sdk/client-s3');
      const client = connect();
      const found = [];
      for (const Prefix of prefixes(userId, tenantId)) {
        let token;
        do {
          const page = await client.send(
            new ListObjectsV2Command({
              Bucket: env.AWS_BUCKET_NAME,
              Prefix,
              ContinuationToken: token,
            }),
          );
          for (const object of page.Contents ?? []) {
            found.push({
              name: object.Key.slice(Prefix.length),
              base: Prefix.includes(`uploads/${userId}/`) ? 'uploads' : 'pictures',
              ref: object.Key,
            });
          }
          token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token);
      }
      return found;
    },
    async remove(Key) {
      const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
      await connect().send(new DeleteObjectCommand({ Bucket: env.AWS_BUCKET_NAME, Key }));
    },
    async files(userId, tenantId) {
      const { GetObjectCommand } = require('@aws-sdk/client-s3');
      return (await this.list(userId, tenantId)).map(({ name, base, ref }) => ({
        name,
        base,
        open: async () =>
          (await connect().send(new GetObjectCommand({ Bucket: env.AWS_BUCKET_NAME, Key: ref })))
            .Body,
      }));
    },
  };
}

function azureStore(env) {
  if (!env.AZURE_STORAGE_CONNECTION_STRING && !env.AZURE_STORAGE_ACCOUNT_NAME) {
    return null;
  }
  const container = async () => {
    const client = await require('@librechat/api').getAzureContainerClient();
    if (!client) {
      throw new Error('storage_off');
    }
    return client;
  };
  return {
    async list(userId) {
      const client = await container();
      const found = [];
      for (const base of BASES) {
        const prefix = `${base}/${userId}/`;
        for await (const blob of client.listBlobsFlat({ prefix })) {
          found.push({
            name: blob.name.slice(prefix.length),
            base: base === 'uploads' ? 'uploads' : 'pictures',
            ref: blob.name,
          });
        }
      }
      return found;
    },
    async files(userId) {
      return (await this.list(userId)).map(({ name, base, ref }) => ({
        name,
        base,
        open: async () =>
          (await (await container()).getBlockBlobClient(ref).download()).readableStreamBody,
      }));
    },
    async remove(name) {
      await (await container()).deleteBlob(name, { deleteSnapshots: 'include' });
    },
  };
}

/**
 * @param {{ folders: { images: string, uploads: string }, env?: NodeJS.ProcessEnv, stores?: object[] }} options
 */
function createFileEraser({ folders, env = process.env, stores }) {
  const all = stores ?? [localStore(folders), s3Store(env), azureStore(env)].filter(Boolean);

  /** What is still there of theirs, the kept avatars aside. */
  async function theirs(userId, { tenantId, kept = [] } = {}) {
    const found = [];
    for (const store of all) {
      for (const file of await store.list(userId, tenantId)) {
        if (!isKept(kept, userId, file.name)) {
          found.push({ store, ref: file.ref });
        }
      }
    }
    return found;
  }

  return {
    async erase(userId, options) {
      const found = await theirs(userId, options);
      for (const { store, ref } of found) {
        await store.remove(ref);
      }
      for (const store of all) {
        await store.tidy?.(userId);
      }
      return found.length;
    },
    count: async (userId, options) => (await theirs(userId, options)).length,
  };
}

/**
 * @param {{ folders: { images: string, uploads: string }, env?: NodeJS.ProcessEnv, stores?: object[] }} options
 */
function createFileReader({ folders, env = process.env, stores }) {
  const all = stores ?? [localStore(folders), s3Store(env), azureStore(env)].filter(Boolean);
  return {
    /** `[{ name, base: 'uploads' | 'pictures', open() }]` of every file under their folders. */
    async list(userId, tenantId) {
      const found = [];
      for (const store of all) {
        found.push(...(await store.files(userId, tenantId)));
      }
      return found;
    },
  };
}

module.exports = { createFileEraser, createFileReader };
