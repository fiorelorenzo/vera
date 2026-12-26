# The code reader

`features.codeReader`, off by default. A service of its own (`code-reader`, `src/services/code-reader`) that keeps a read-only copy of every
repository a project links and answers questions about it at a named commit. It needs `features.settings`, which holds the access to GitHub,
and the credential `CODE_READER_API_KEY`, its bearer. A broad question can be handed to a few readers that work on it at once
([Research](#research)). With `features.codeChecks` as well, a chat can also run a command on a throwaway copy of a commit
("Running a check" below).

```yaml
features:
  codeReader: true
credentials:
  CODE_READER_API_KEY: code-reader.token
codeReader:            # every value has a default
  diskGiB: 20          # all the copies together
  repositoryGiB: 4     # one copy
  keepDays: 30         # a copy nobody read for this long is deleted
  research:            # each reader of one repo_research
    readers: 3         # at most this many at once (1 to 5)
    calls: 6           # model calls of a reader
    tokens: 60000      # input and output of a reader
    seconds: 240       # how long a reader works (at most 480, under the server entry's timeout)
    usd: 0.5           # what a reader may cost, at the ledger's prices
  # port: 8337
```

## Who reads

Every request asks the access service first (`code/access-client.mjs`), with the head's signed identity of audience `code-read`: a copy on
disk grants nothing. A person who is not in the project, a paused link and a removed one get nothing from the next request on. A link the
access service could not ask GitHub about is read for ten minutes after it was last checked and good, then refused until it can be checked.
The project of a chat is the one in its identity; a request that names another is refused.

## The tools

A voice reads the code of its chat's project with five tools of the MCP server `code-reader`:

| Tool | What it answers |
| --- | --- |
| `repo_tree` | the repositories, or a folder's files at the branch's latest commit, as many levels deep as fit in 300 lines |
| `repo_search` | a regular expression or (`literal`) a text, under a folder, a file or a pattern, in every linked repository unless one is named; with `name`, where an identifier is defined and where it is used |
| `repo_read` | up to 10 files or ranges in one call, each `path`, `path:40` or `path:40-90` |
| `repo_history` | the commits of the branch or of a file, who last wrote some lines, what a commit changed, what a pull request changes |
| `repo_research` | a question that takes reading across many files: a few readers at once, and one report with sources ([Research](#research)) |

`repo_tree` is loaded from the start and the other four wait behind `tool_search`, so a voice pays about 400 tokens a turn for the
reader, and about 2,700 once it has loaded all five (estimated as `src/shared/tool-cost.mjs` does). The sync never fails for the
reader's sake (`src/shared/voice-tools.mjs`): a voice whose ceiling has no room for the door keeps it behind `tool_search` too, and
one that cannot hold even that without losing something it had goes without the reader, which the sync says.

The person, the project and the voice come from the head's signed identity alone. A chat outside a project, or of a project with no
linked repository, is told in one sentence how to get there.

Each answer names the repository and the commit it read, is bounded, and says what it left out and how to go on. A conversation
goes on at the commit it started on for 15 minutes, so that its line numbers agree; `repo_tree` brings the copy up to date whenever it
is asked. When GitHub cannot be reached, the last copy is read and the answer says so.

**Definitions** are found by text: the lines that hold the name as a word, told apart by a few patterns for the language of the file
(`definitions.mjs`: JavaScript and TypeScript, Python, Go, Rust, Ruby, PHP, the JVM languages, C and C++, shell, SQL). It misses a
re-export or a destructuring that renames, a computed or generated name, and a signature that runs over several lines in a language
with no keyword for functions; symbols that share a name are not told apart.

**In the chat**, a step's row says what was read (`Read api/orders/status.ts, lines 40-60`), and a `path:line` cited in code marks
opens that line on GitHub at the commit it was read at, in the answer that read or found the file and in the ones after it in the
conversation. The head builds the address from the structured content of the tools' results (`{ code: [{ repository, commit, paths }] }`,
at most 12 KB of paths a call), never from the text of a result, of a repository or of the model.

**A shared chat** carries none of what the reader was asked or answered: for colleagues, guests and public links, in a subagent's
calls too, and for copies made earlier, since it is left out as the copy is read (`packages/data-schemas/src/methods/share.ts`). The
copy says a call was made and that code read in a project is not shared, and the share dialog says so before. What the answers
themselves quote from the code does go out, as any of their words. The owner's own exports stay whole.

In the text, every line that comes from a repository is behind a line number, a commit id, an indent, a diff mark or `>`, and a name
or a message that may hold one is made one line.

## Research

`repo_research({ question, context?, repositories?, paths? })` sends a few readers over the code at once (`research.mjs`,
`research-tool.mjs`) and answers one report. The voice is offered it where it is offered `web_research`: where the tenant has a research
model (`researchCanSearch`).

**Whose it is.** As [web research](websearch.md#web_research-a-research-run): the research job's model of the person who asked, on their own
account or key, with the head's signed identity and nothing from an argument. Each model call is a ledger row of theirs, `research`, with
the chat's project. The reader makes no call to a provider and holds no provider's key: it asks the websearch service's
[research relay](websearch.md#the-research-relay) for each one.

**The loop.** A first call splits the question into parts, one a reader. Each reader then works in steps: it is shown what its last actions
answered, records what those lines say, and asks for at most four more actions: a search, a name's definitions and uses, lines of a file, a
folder. The step a model is asked (words in, JSON found and checked by code, one retry) is the one web research uses
(`src/shared/research/steps.mjs`). Code holds the task, the actions, the repositories and `paths` that may be read and the commit each is
read at (its branch's head when the run starts). A reader has no other tool: nothing is written or run, and nothing reaches the network.

**Every claim is checked by code** (`evidence.mjs`) against the lines that reader was actually shown, not the ones a command fetched:
a claim comes with its lines and a quoted piece of them. It is unmarked, and `verified` in a plan, only when the quote is on the lines the
reader itself cited and tells something (at least 12 characters with a name that is no keyword). A quote found elsewhere in what was read
moves the citation there and leaves the claim marked "not checked", as does a quote that is not there or tells nothing; a claim whose
lines were never read, with its quote nowhere else, is dropped and counted. A checked claim says its quoted text is there, not that the
sentence is right. The report is written by code, so it holds no point that went through no check, and the words of a model or a
repository are made inert Markdown (no link, picture, markup or formula). It lists what code searched for and did not find, apart from
what a reader only says is missing (marked as not checked), what was left out, and the readers, calls, tokens, money and time it took.

**Limits** (`codeReader.research`) are each reader's: model calls, tokens, money and time. At 70% of its tokens or money, or near its time,
a reader makes a last call to write down what it has. The money is the ledger's price of each call, on a key or on a plan (then what the
tokens would have cost). A call the head could not price (the row was not written, or the table has no price for the model) counts against
the limit at the dearest list price (15 and 75 dollars a million tokens in and out), and the report says the cost is not known. One run at
a time for a person, three on the service; the relay bounds a person's calls and money again on its own side.

**In the chat**, the call's row shows who reads what: the service sends MCP progress notifications, which the head turns into
`on_tool_progress` events (asked of the code reader alone, `packages/api/src/mcp/progress.ts`), and the finished call draws its report
folded under it, with each `path:line` opening on GitHub. Stopping the answer stops the run: the head's cancellation aborts the model calls
in flight. Closing the app does not: the head goes on, and the report is in the chat when it is opened again. A head or service restarted
in the middle loses the run.

**In a plan**, `plan_note({ research: "<id>" })` records the report's findings with their sources. The planning service fetches them from
the reader (`GET /v1/research/<id>`) with the identity the head signed for it, so no model copies a commit or a line number. The
findings are kept in memory for a day, for the person and project they were made for, and answered only while that person may still read
every repository of the report; a link that is removed takes its reports with it. After a restart the voice gives them itself.

A reader checks again that the person may read a link at least once a minute (signing the call's identity again for itself), so a paused or
removed link stops being read.

### Mounting

With `features.codeReader` on, the loader adds the server `code-reader` (on `codeReader.port`) to the voices that mount the `projects`
server, or to every voice where none does: turning the feature on in Settings is all it takes, and no tenant file names it. A file that
declares a server `code-reader` with the reader's bearer says itself which voices get it. A voice narrows the mounted server with
`deny` or `keep`, as any other.

## Running a check

`features.codeChecks`, off by default, needs `features.codeReader` and `features.workspace`. It adds one tool, `repo_check`, which waits
behind `tool_search` and costs about 250 tokens a turn once loaded:

| Argument | What it is |
| --- | --- |
| `command` | a shell command (`pnpm install --frozen-lockfile && pnpm test`), at most 4,000 characters, run by `bash -o pipefail` at the root of the linked folder |
| `repository`, `commit` | as in the other tools: without them, the one linked repository at the commit the conversation reads |
| `timeoutSeconds` | a shorter limit than the installation's |

The reader runs nothing itself. It makes a tar of the commit's tree from git's objects (no checkout, so no hook, filter or attribute of
the repository has a say) and sends it with the command to the workspace service (`POST /v1/check`, with a key of its own,
`code-check.key`, which `render` makes and which opens that route alone, and the chat's signed identity), whose sandbox unpacks it in a
directory made for that run and removes it after. A linked folder means that folder alone is in the copy. Left out, and said in the answer:
files over 2 MB (they are never fetched), submodules, links whose target leaves the tree. There is no git history. A tree over 50,000 files
or 256 MB is refused.

**The run** is one container of the [workspace sandbox](workspace.md#running-code) with nothing of anybody's in it: no voice's folder, no
home, no key, no lease, `NetworkMode: none`, the caps of `workspace.jobs` (CPU, memory, time, which is at most nine minutes, output),
`workspace.checks.diskMb` of disk, one check of a project at a time (`workspace.checks.concurrentPerProject`), counted against the person's
own runs and the machine's memory too. A chat that is stopped ends the run and its container.

**The way out** is one socket, made for that run, that reaches `workspace.checks.registries` (npm, Yarn and PyPI unless the file says
otherwise; an empty list is no network) over HTTPS. The proxy ends their TLS and carries only what is plainly one read:

- `GET` or `HEAD` in HTTP/1.1, for a path, with no body (no `Content-Length` but 0), no chunks, trailers, upgrade or `Expect`; a header
  folded over lines or two lengths end the connection. One request for each connection, on a connection of its own to the registry.
- No query: npm, pnpm, Yarn and pip install without one, and no registry is excepted.
- `User-Agent` is always `vera-check`; of the client's headers only `Accept`, `Accept-Encoding`, `Range`, `If-None-Match` and
  `If-Modified-Since` go on. Never `Authorization` or a cookie.
- npm's audit (a `POST` of the dependency list) is refused unless `workspace.checks.npmAudit` is true, and npm is told not to run it at
  each install.
- No plain-http request and no other host or port, and nothing is tunnelled unread.

What code on a check can still do is say a little by which public files it asks for, which a registry's download counts show.

```yaml
features:
  codeChecks: true
workspace:
  checks:                      # every value has a default
    registries: [registry.npmjs.org, registry.yarnpkg.com, pypi.org, files.pythonhosted.org]
    npmAudit: false
    concurrentPerProject: 1
    diskMb: 4096
```

**The answer** names the repository and commit, the command, when it ran and for how long, what the copy held, and the end of the output
(12 KB, marked as data). `passed` is exit 0 and `failed` any other exit. A run that was **short of something** (a file of the tree left out
of the copy, or a read the socket refused: another host, a query, a registry it could not reach) keeps a pass, which says what was missing
and offers its `plan_note` finding as not `verified`; for any other exit it has **no verdict**. There is no verdict either when the setup
did not finish (the wrapper says it did with a word of that run on stderr, where the command's output never goes), when the run passed its
time, memory or disk, or, for an exit other than 0, when the output says the sandbox lacked something: Docker, a database or another
server, another runtime version, a program, a host. The answer says why in words, and a run with no verdict offers no finding. A finding's
source is `{ repository, commit, command }` ([planning.md](planning.md)). In the chat the step's row says `Tried pnpm test · passes`,
`fails` or `no result`, and a pass short of something says so first (`Passes, partial copy: pnpm test`); under it are the commit, the
time, what was missing and the last lines. Like the rest of the reader's calls, none of it is in a shared copy of the chat.

Nothing of a check is stored but the chat's own message: the copy, what was installed and what was written are removed with the run (the
next start of the workspace service removes what a crash left, and a backup never carries the workspace's `scratch/`). The egress
service's log (`registries.log`) has the registry hosts reached and the refusals, with no person in it.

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

There is no index and no work tree. Search is `git grep` on the commit, history is `git log`, `git blame` and `git diff-tree`, a file is read from git's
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
- The service has no home, a read-only root and no capability; it is given its own bearer, the key that verifies identities and the key of
  the websearch service's model relay, which opens one capped, booked model call for a person and nothing else. No provider's key is here.
- A text that asks a reader to change its task, read elsewhere or call a tool can change nothing but what the reader writes: the task, the
  actions, the scope and the limits are code, the text is put between marks no file can know, and a claim has to stand on lines that were read.

## Interface

Loopback, bearer `CODE_READER_API_KEY`:

| Request | What it does |
| --- | --- |
| `POST /v1/refresh { project, repository }` | brings the copy to the branch's head; answers `{ commit, at, files, truncated }`. Needs the signed identity of a chat of that project |
| `POST /v1/forget { project, repository? }` | erases what is held for one link, or for all of a project's |
| `POST /mcp` | the tools of a voice (above, `repo_check` among them where checks are on), with the same signed identity |
| `GET /v1/research/<id>` | a report's findings, for the planning service: no bearer, the person's identity signed for audience `planning` |
| `GET /status` | how many copies, and their size |

`repository` is the link's own id. The reading functions (tree, search, read by lines, usages, log, blame, changes) are `reader.mjs`; the
tools of a voice (`tools.mjs`) are built on them. A pull request is asked of GitHub with the link's read token (`pulls.mjs`).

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
  which is on the host's network. It is for git reading a repository, and never runs a repository's own code: a check is run by the
  workspace service's sandbox, a container of its own for each call.
- **The volume.** One per tenant, holding caches alone: losing it costs one slow first request per repository. No backup, no migration.
- **More than one instance.** A volume belongs to one process: its locks and its count of readers are in memory. A second instance gets its
  own volume and its own copies, and needs no coordination to be correct, since every request asks the access service. Route by repository id
  so that two instances do not both copy the same one. `forget` must reach every instance; one that misses it erases the copy on the
  project's next request or after `keepDays`.
- **No timers.** Eviction runs after a refresh and at start, not on a clock.
- **Checks.** The copy of a check goes over HTTP and lives only in the run's own directory, so the reader and the sandbox need not share a
  disk. The limits of runs at once are in the workspace service's memory, one instance of it per volume.
