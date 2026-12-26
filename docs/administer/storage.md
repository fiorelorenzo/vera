# Storage

Where uploaded files and those Vera makes are kept. Open **Settings**, then **Storage**.

## Choose a place

1. Under **Where the files are**, pick the **Kind**: **This server**, **S3 bucket** or **Azure Blob**.
2. Fill in the bucket or container and its credentials.
3. Press **Test the bucket** or **Test the container**: it writes a file, reads it back and deletes it.
4. Save.

Choose before people upload: files already here are not moved from this page, and once files are in a bucket, the bucket and the kind no longer change. A [backup](backup-and-updates.md) does not copy the bucket or the container: protect it there.
