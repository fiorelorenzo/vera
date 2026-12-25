# The code reader

`features.codeReader`, off by default. A service of its own (`code-reader`, `src/services/code-reader`) that keeps a read-only copy of every
repository a project links and answers questions about it at a named commit. It needs `features.settings`, which holds the access to GitHub,
and the credential `CODE_READER_API_KEY`, its bearer.

```yaml
features:
  codeReader: true
credentials:
  CODE_READER_API_KEY: code-reader.token
codeReader:            # every value has a default
  diskGiB: 20          # all the copies together
  repositoryGiB: 4     # one copy
  keepDays: 30         # a copy nobody read for this long is deleted
  # port: 8337
```

## Who reads

Every request asks the access service first (`code/access-client.mjs`), with the head's signed identity of audience `code-read`: a copy on
disk grants nothing. A person who is not in the project, a paused link and a removed one get nothing from the next request on. A link the
access service could not ask GitHub about is read for ten minutes after it was last checked and good, then refused until it can be checked.
The project of a chat is the one in its identity; a request that names another is refused.

## The copy

One bare repository per GitHub repository id and branch, under `/var/lib/vera/code-reader` on the volume `code-reader-copies`, which no other
service mounts. Projects that link the same branch share it; another branch is another copy, so what one costs or lacks never changes what
another project gets. No answer says who else has a copy, and a project's first request fetches its branch itself.

A copy is brought to the head of the linked branch before an analysis (`POST /v1/refresh`), in two steps when it is new: the last commit
first, which is enough to read and search, then the history. A file over 2 MB is never fetched, and answers say it was left out. A repository
whose history does not fit its limits keeps its last commit alone (`log` then says so, `blame` is refused); one that does not fit at all is
refused, and not downloaded again for an hour (ten minutes for one GitHub did not finish sending). A history that came too slowly is asked
for again later. A force push replaces the branch.

Two fetches run at once and sixteen wait; four reads run at once, two of one project, with a bounded queue behind them. Past a queue the
request is refused. Refreshes of a link asked before its fetch starts are one fetch. A regular expression whose counts unfold into too much is
refused.

There is no index and no work tree. Search is `git grep` on the commit, history is `git log` and `git blame`, a file is read from git's
objects. Only tracked files exist there, so what the repository ignores is never searched. Reads run in a second git directory of the copy
that borrows its objects and knows of no remote: a git that knows one (2.56) tries to get the left-out files from it before searching, and
fails. A file whose earlier version was too large has no `blame`, and a rename is not followed past a commit that removed a large file.

Copies go when their last link is removed (`POST /v1/forget`, and again on the next question of the project), after `keepDays` without use,
and least recently used first when they pass `diskGiB`, checked after every refresh and when the service starts. A copy in use is removed
only once the reading ends. They are not in the backup: each
is made again when it is next needed. Turning the feature off stops the service and leaves the volume; `docker volume rm
vera_code-reader-copies` removes what it holds.

## A repository is untrusted

- Nothing is checked out: no filter, no hook, no submodule, no LFS download. A link is read as its target's text and never followed.
- git gets a whole environment of its own and reads no configuration of the machine; hooks and the file system monitor are off, and the
  copy's config is written by the service before every fetch.
- A read is offline (`GIT_NO_LAZY_FETCH`). Only a fetch reaches GitHub, over HTTPS alone, with a token limited to the linked repository,
  which is read from a pipe: it is in no argument, variable, file or log.
- Every fetch and read has a time limit and every answer a size limit, so a repository built to unpack into millions of files ends at them.
- `blame` follows a file to where it came from: a line last written outside the linked folder is shown without who and when.
- The service has no home, a read-only root and no capability; it is given its own bearer and the key that verifies identities, nothing else.

## Interface

Loopback, bearer `CODE_READER_API_KEY`:

| Request | What it does |
| --- | --- |
| `POST /v1/refresh { project, repository }` | brings the copy to the branch's head; answers `{ commit, at, files, truncated }`. Needs the signed identity of a chat of that project |
| `POST /v1/forget { project, repository? }` | erases what is held for one link, or for all of a project's |
| `GET /status` | how many copies, and their size |

`repository` is the link's own id. The reading functions (tree, search, read by lines, log, blame) are `reader.mjs`; the tools of a voice are
built on them.

## How long it takes

Measured once on 2026-12-25 on an 8 core machine, over loopback (so without the download), on a generated repository of about 1 GB: 20,000
files at the head, 1,500 commits, 200 MB of it in files over 2 MB.

| Step | Time |
| --- | --- |
| first copy, last commit: reading and search possible | 8 s |
| first copy, then the history | 33 s more |
| refresh with nothing new, or five commits | under 0.5 s |
| search of a text that is in no file | 0.9 s |
| read a file, `log` or `blame` of one | under 0.3 s |

The copy takes 694 MB of disk (the large files are not in it) and the largest git process about 200 MB of memory. From GitHub add the download:
about 700 MB here, a minute at 100 Mbit/s. A first copy has 15 minutes.

## Hosted

- **The runtime.** The service runs git through `src/shared/runtime`, a first interface with one adapter: a process inside the service's own
  container. That adapter confines nothing by itself: no memory, process or network limit beyond what Docker puts around the whole service,
  which is on the host's network. It is for git reading a repository, and must never run a repository's own code: running a project's checks
  (LOR-1903) needs an adapter that starts a container or machine of its own, which a hosted installation adds the same way.
- **The volume.** One per tenant, holding caches alone: losing it costs one slow first request per repository. No backup, no migration.
- **More than one instance.** A volume belongs to one process: its locks and its count of readers are in memory. A second instance gets its
  own volume and its own copies, and needs no coordination to be correct, since every request asks the access service. Route by repository id
  so that two instances do not both copy the same one. `forget` must reach every instance; one that misses it erases the copy on the
  project's next request or after `keepDays`.
- **No timers.** Eviction runs after a refresh and at start, not on a clock.
