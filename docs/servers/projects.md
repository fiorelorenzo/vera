# Projects

A project is a chat project of the head plus a folder of pages: Markdown, and documents such as a contract or a spreadsheet. This page is the service that keeps the folders. Why a project is a folder of pages, and who may read and write one, is in `docs/decisions.md`, "Projects".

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

The person comes from the signed identity and from nowhere else, so another person's project answers "no such project", as one that never existed does. A call through a client voice reaches only the projects bound to that voice; the `chat` voice and the project page reach all of the person's. A tool call must name its voice, which the head signs from the agent that makes it: one that names none is refused.

## Changes

Every change is one commit, with its author: the person, a voice acting for the person, or a machine. Nothing is pushed anywhere. A page's version is the git blob id of its content, and a write names the version it was built on:

- the current version: applied;
- anything else, or none for a page that exists: refused with a conflict that names the current version, and nothing is written.

An undo is a new commit that reverts one change. It is refused, leaving the pages as they are, when a later change stands on the same text. Deleting a project in the head leaves its repository in the service's state, unreachable, until removed by hand.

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

`GET /v1/projects`; `GET /v1/projects/<id>/pages`; `GET`, `PUT` (`content`, `base`) and `DELETE` (`base`) on `/v1/projects/<id>/page`; `GET` and `PUT` on `/v1/projects/<id>/file` for a document's bytes; `GET /v1/projects/<id>/history`; `POST /v1/projects/<id>/undo` (`commit`). All behind the bearer and the signed identity. A voice's tools are on `/mcp`: `list_projects`.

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
