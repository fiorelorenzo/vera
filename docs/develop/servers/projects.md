# Projects

A project is a chat project of the head plus a folder of pages: Markdown, and documents such as a contract or a spreadsheet. This page is the service that keeps the folders. Why a project is a folder of pages, and who may read and write one, is in `docs/develop/decisions.md`, "Projects".

## Where it runs

| | |
| --- | --- |
| Compose service | `projects` (container `vera-projects`, profile `projects`), on `features.projects` (default off) |
| Code | `src/services/projects/` |
| Port | 8335 on `127.0.0.1` (the port of the `projects` server entry) |
| State | `repos/<project id>/`, one git repository per project, in `VERA_STATE_DIR` under the services' home (`.local/state/vera/<tenant>/projects/`), so `veractl backup` and `restore` carry the pages and their history |
| Auth | the bearer the `PROJECTS_API_KEY` credential names, and the signed identity of the person (`x-vera-identity`, audience `projects`) on every call |

With the flag off the installation has no container, variable or credential of it.

## The record and the content

The record of a project (name, description, instructions, the voice it is bound to, the project it sits under) is the head's own chat project, where only a person changes it. The service reads it from the head's database to decide what a caller reaches and writes nothing there. The content is the repository.

The person comes from the signed identity and from nowhere else, so a project that is neither theirs nor shared with them answers "no such project", as one that never existed does. A shared project (`docs/administer/multi-user.md`, "Shared projects") is read, and with edit changed, by the same calls; a change by a reader is refused (403), and its pages start from its owner's frame. A call through a client voice reaches only the projects bound to that voice; the `chat` voice and the project page reach all of the person's. A tool call must name its voice, which the head signs from the agent that makes it: one that names none is refused.

## Nesting and the starting pages

A project has no fixed meaning: an engagement, a client with its engagements under it, or anything a person makes of it. In the project's edit dialog, "Inside" puts it under another of the person's projects, or back at the top; it keeps its pages and chats either way. A project cannot sit under itself or under its own sub-projects, a tree is at most 4 deep, and deleting a project moves its sub-projects up to where it sat. A sub-project's readers also read its parent's brief.

A project's repository starts, the first time it is opened or written, from a frame: the person's own when they have one (edited like a project, at `/v1/projects/frame/...`), else the installation's (the files under `projects/frame/` of the tenant directory), else a built-in one in the installation's default language (`brief.md`, `status.md`, `people.md`, `glossary.md`, `decisions.md`). The frame is only a starting point: the code relies on `brief.md`, the first section of `status.md` and the date in a note's file name.

## What a project chat carries

Every turn of a chat filed in a project, a scheduled chat included, gets after the project's instructions: what it is for, `brief.md`, the first section of `status.md` (up to its second `##` heading), the brief of the project it sits under, and an index of the other pages (path and first line, the notes newest first). It is labelled as user-provided context, subordinate to policy. It is at most 12,000 characters less the instructions (never under 6,000), about 3,000 tokens however long the pages grow, and holds no time or author, so the cached prompt changes only when a page does. A project bound to a voice gives its pages to that voice and to the chat voice; one bound to none, to whichever voice its chat talks to. A turn never fails for want of the pages: with the service away it carries the instructions alone.

## Memory

The archive stays one per person and recall stays unfiltered. What a project chat retains is tagged `project:<slug of the name>` by the memory gate, from the head's own call (`_meta`, `vera/projectTag`), never from a tool argument. The project lists older tags that belong to it in its edit dialog (another repository's `project:` tag, a `client:` tag); a renamed project keeps its old name's tag there by itself. The chat's context names these tags, so asking for the project's memories recalls with them. Two projects of one name share a tag. With `features.projects` off nothing is tagged.

## The voices' tools

On `/mcp`, mounted like any server (`voices[].servers`): `list_projects`, `list_project_pages`, `read_project_page`, `search_project_pages` (a plain scan of the text pages, no index), `write_project_page`, `add_project_note`, `propose_brief_change` and `project_repositories` (the linked repositories of the chat's project with their latest commit, `docs/develop/servers/code-access.md`). None needs an approval card in a project of one person, since every write is a commit in their history and can be undone; in a shared one the three writes ask (below). Apart from the first one (below), a voice never writes `brief.md`: it proposes a whole new brief with the reason, and it changes only when the person accepts it on the project page, under their name; a brief changed in between is not written over.

The person, the voice and the project of the chat come from the head's signed identity, never from an argument. In a project chat the tools act on that project: a read may name another one the voice reaches, a write may not. A client voice reaches the projects bound to it (the project's Voice field) and the project of its chat when that one is bound to none; the chat voice reaches all of the person's. In a project chat the voice's project tools are loaded from the first turn; elsewhere they wait behind tool search unless the voice lists them as eager. An agent of a paired machine has no voice: the identity names the machine instead, it reaches every project of its person, and what it writes carries the machine's name. A call that names neither is refused.


## Importing a folder

`vera project import <folder> [--project <name>] [--dry-run]`, on a paired machine that receives connectors, sends a folder into the person's project of that name (the folder's by default), made if there is none. `AGENTS.md` (else `CLAUDE.md`) becomes the instructions of a project the import makes, when it is at most 16,000 characters; otherwise it stays a page (an existing project's instructions are never touched); `STATUS.md` becomes `status.md`; other pages (`.md`, `.txt`) and documents (PDF, Office, images, mail) keep their paths. A starting page nobody has written is replaced; anything already written in the project is left. Left on the machine and listed with the reason: secrets files and any page holding what reads as a key, data files, hidden files, links, other kinds of file, and what is over a limit. Each write is a commit under the machine's name. A shared project is refused, so nothing a machine holds reaches other people unread. With `--archive`, after an import that lost nothing, the folder is moved beside itself (`<folder>.imported`) on a yes typed at the terminal; nothing is deleted. Nothing is kept in step afterwards.

## Writes to a shared project

A voice may use the person's own memory and mail, and a shared page is read by others. So in a project shared with anyone, `write_project_page`, `add_project_note` and `propose_brief_change` stop on an approval card that shows the text; in a project nobody else reads they run as before. The head decides it (`api/server/services/projectPageApproval.js`, a tool-approval hook, so no policy entry can switch it off), for the owner's chats and a member's alike; a run with nobody to ask, a scheduled chat included, does not write. A paired machine's agent cannot be asked, so the service refuses its writes in a shared project; in the person's own unshared ones they run as before.

## Proposals from quiet chats

Fifteen minutes after a project chat's last message, the service reads what the person and the assistant wrote since the last time (never a tool's call or answer) and asks a model for what was settled: entries for `decisions.md`, `people.md`, `status.md` or `glossary.md`, each with the sentence it comes from. An entry whose sentence is not in the chat is dropped. They wait on the project page, seen only by the person whose chat it was, and nothing is written without their yes; accepting appends `- <date of the sentence>: <entry>` to the page under their name, which can be undone like any change. A chat in a project the person only reads is not looked at, nor is a temporary one. The pass is the skills learner's job (`models.services.skills`), on the model and account of the person whose chat it is; with no learner model listed it does not run. It is held while that plan is above 80% of a window, and a chat that cannot be paid for is kept and read once that changes (let go after 30 days); `/status` counts what waits and why.

## Open work

A project links tracker projects: Linear projects, or Jira projects by their key, on the person's own tracker connectors (the vendors' own MCP servers, `mcp.linear.app` and `mcp.atlassian.com`). "Open work" on the project page lists, for each link, the items that are not closed and, for Linear, the latest project update; Jira has no project update. The head reads them with the connector's own read tools as the signed-in person, on every load, and keeps none of it: an issue closed in the tracker is gone at the next reload, and nothing is copied into a page. A person whose role does not reach a link's connector, or who has not signed in to it, is told so for that link. A read that an administrator's approval policy denies is not made.

The links are part of the project's record, so only a person changes them (`/api/tenant/project-work/`, `routes/tenantProjectWork.js`; the reading is `@librechat/api`'s `projects/work.ts`). A project chat's block names the linked tracker projects, so a voice that holds the connector reads them live with its own tools when asked where the work stands.

GitHub issues of a repository, or a Projects board, link the same way where the installation has a GitHub App people sign in to: they are read with each person's own sign-in instead of a connector (`docs/develop/servers/code-access.md`, "GitHub as a tracker").

## Code

A project can also link GitHub repositories. Its page shows them with branch, folder and the date of their last commit, or why one is paused; the first is linked from the project's menu, and a project that links none shows nothing of them. A project chat's block names them, and every member's chats in the project may read them (`docs/develop/servers/code-access.md`).

## The first brief

A project the person makes opens on one question, and the answer is sent as the first message of a new chat in it. For an hour after the answer, the block of its owner's project chats tells the voice to write `brief.md` from what the person says, and `write_project_page` takes that one write with no proposal. The service decides, from nothing the model says:

- the head marked the project when the person made it (`firstBriefUntil`, a day ahead). A project made before this, imported from a folder or made by a paired machine has no mark and behaves as before;
- the offer is not spent: the question was not put aside, and no proposed brief was accepted or refused;
- the owner sent an answer on the question's screen less than an hour ago. The page arms this as it sends (`POST /v1/projects/<id>/first-brief/arm`), which no voice, machine or chat can ask, and the offer alone only gets proposals;
- the call comes from the chat that answer started: the head names the chat beside the call, out of the model's reach (`_meta`, not the signed identity), and that chat must be filed in the project, have begun since the answer and open with its words (the service keeps their digest);
- the call comes through a voice (no paired machine, no app outside Vera), and the signed identity names that project and its owner;
- the history of `brief.md` holds only the change that put the starting pages there, so an edit, a removal or an undo back to the same words ends it, and a frame without a `brief.md` never gets it;
- no sub-project of it is shared, since its members read this brief.

A schedule or a round answers on no screen and opens its chat with other words, so before an answer, and in every other chat, it only proposes. Sending again, after a turn that wrote nothing, arms the new words for a new hour; once the brief is written nothing arms it again. A later turn of the armed chat itself, within the hour, can still write. An answer that a private-text rule changes before it is stored no longer matches the armed words, so its brief is proposed. The write is made on the version read before these checks, so of two at once one is refused; it is in the page's history and can be undone. In a shared project it stops on the same approval card as any write.

## The project page

With the feature on, a project's page shows its pages where the instructions panel was: the tree (the frame's pages, notes newest first, drafts, documents) beside the open page, which starts at the status, with who changed it last, its history and an undo; what voices proposed and waits for a yes sits over the chats; a question typed at the bottom opens a chat of the project with it sent. Instructions stay in their dialog, reached from the tree.

**New project** asks for a name and, where the person may share, who sees it: only them, or people picked as in the share panel. "Put it inside another" is one press away; description and voice are set on the project's page. Should sharing fail once the project is made, it stays private and its page offers to try again. While the offer is open and no page has been written (or words already sent have not become the brief), the owner sees the question in place of the pages, with what can be added today under it (files where file search is on, a chat of theirs, the trackers their connectors reach, a repository where they may link one); it can be put aside for good, and the instructions are reached beside that. Sent, the person is taken back to the page once the chat's turn has started, which says the brief is being written; where others read the project they stay in the chat, where the write asks for their yes. A turn that ends with the brief still untouched brings the question back with the words in it. Those words are kept in the browser tab only. On a phone the page has three tabs: status, pages, chats. "Starting pages" on the projects list opens the person's own frame. The head serves these through `/api/tenant/project-pages/`, a proxy that signs the signed-in person and forwards only the routes the page uses.

## Changes

Every change is one commit, with its author: the person, a voice acting for the person, or a machine. Nothing is pushed anywhere. A page's version is the git blob id of its content, and a write names the version it was built on:

- the current version: applied;
- anything else, or none for a page that exists: refused with a conflict that names the current version, and nothing is written.

An undo is a new commit that reverts one change. It is refused, leaving the pages as they are, when a later change stands on the same text. Deleting a project has no undo: the head tells the service (`POST /v1/projects/<id>/gone`), which removes the project's repository and proposals at once. At its start, and daily, the service also looks for folders whose project is gone, one deleted while it was off among them. Those it does not destroy: it moves them to `removed/`, with the date, keeps them 30 days and puts them back as soon as the project is seen again, so a record hidden for a while costs no page. When more than five, or most of them, look gone at once it moves nothing and logs an error. In every case the head's database decides, asked across every tenant: one that does not answer, or has no account in it, changes nothing. An erasure removes a person's pages from `removed/` at once.

A server called `projects` in a tenant file is this service only when it authenticates with `PROJECTS_API_KEY`; another one of that name is left alone. When the service starts it drops what a stopped process left half written.

## Limits

| What | Limit |
| --- | --- |
| a page (`.md`, `.txt`) | 1 MiB |
| a document | 20 MiB |
| one project, history included | 500 MiB |
| pages and documents in one project | 2,000 |
| a path | 240 characters, 6 folders deep, no segment starting with a dot |

## The API

`GET /v1/projects`; `GET /v1/projects/<id>/brief` (its brief and its parent's); `GET /v1/projects/<id>/context` (the block of a chat); `GET /v1/projects/<id>/pages`; `GET`, `PUT` (`content`, `base`) and `DELETE` (`base`) on `/v1/projects/<id>/page`; `GET` and `PUT` on `/v1/projects/<id>/file` for a document's bytes; `GET /v1/projects/<id>/history`; `POST /v1/projects/<id>/undo` (`commit`). All behind the bearer and the signed identity; `GET /v1/projects/<id>/proposals` and `POST /v1/projects/<id>/proposals/<pid>` (`accept`) are the person's answer to what a voice proposed.

## Configuration in `tenant.yaml`

```yaml
features:
  projects: true
credentials:
  PROJECTS_API_KEY: projects.token
servers:
  - name: projects
    transport:
      kind: streamable-http
      url: http://127.0.0.1:8335/mcp
    auth:
      kind: header
      header: Authorization
      ref: PROJECTS_API_KEY
      scheme: Bearer
    healthcheck:
      tool: list_projects
      args: {}
    chatMenu: false
    timeout: 60000
    identity: sam
voices:
  - id: chat
    servers:
      - projects
```

Put the token in place first (`umask 077; openssl rand -hex 32 > <clients dir>/<tenant id>/projects.token`), then `veractl up --tenant <tenant id>`. The database password (`MONGO_PASSWORD`) is given to the service as well. `veractl doctor` shows `service vera-projects` and `server projects`, a real `list_projects` call made as the owner.
