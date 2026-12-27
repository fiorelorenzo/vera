# Reading a project's code

A project links GitHub repositories, and from then on every member's chats in that project can read them. This page says who
may link, who may read, what GitHub is asked, and what is kept. The reading itself, a read-only copy and its tools, is the
code reader's (`features.codeReader`).

The Settings service (`features.settings`) does all of it (`src/services/settings/repositories.mjs`, `github-accounts.mjs`):
it holds the GitHub App's key and the people's sign-ins, and it is the only writer of a project record's `repositories`. It
needs `features.projects` for the projects themselves; it does not need Vera Code.

## The App

One GitHub App per installation, `code.githubApp` in the tenant file: the same one Vera Code's runs use where there is one.
An administrator (`settings.write`, `credentials.write` and `users.manage`) sets it up in Settings, Code, with `features.code`
on or off:

- **Created in one step** from a manifest: GitHub makes the App with `contents`, `pull_requests` and `metadata` read (write
  for the first two where Vera Code is on), `issues` and `organization_projects` write, private to the account or the
  organisation chosen, and answers its id, key, client id and client secret, which the service keeps (the two secrets sealed
  in the vault). The two writes are for filing an approved plan as the person who approves it ([planning.md](planning.md));
  a chat's token never writes. An App made before this needs `Issues: write` (and `Projects: write` for boards) added in its
  settings on GitHub, and accepted where it is installed.
- **An existing App** takes its id and `.pem` file, then its client id and a client secret, and needs
  `https://<domain>/api/tenant/github/callback` among its callback URLs.

A private App can be installed only on the account that owns it. An installation whose repositories are in several accounts
makes the App public in the App's settings on GitHub: installing it grants nothing, since only a person who reads a repository
links it.

GitHub redirects back to the head (`/api/tenant/github/callback`, `/api/tenant/github/app/callback`). Both flows are tied to
the browser that started them by an HttpOnly cookie and used once.

## Who links and who reads

- **Linking** (and linking again, and unlinking) is for the project's owner and editors, on the project page, never a chat.
  The person signs in to the App and picks among the repositories they can read where the App is installed, with a branch and
  an optional folder. A project links at most 10. The dialog says that everybody in the project will be able to have the code
  read.
- **Reading**: every member of the project, from a chat in that project, with or without a GitHub account. A chat in another
  project, a chat in none, a guest, a person whose access ended, a paired machine and an app outside Vera get "not found".
  Who asks, through which voice and from which project come from the head's signed identity, never from a tool argument.

The link **pauses** when whoever made it loses access to the repository on GitHub (their account is judged by its id, so a
renamed or recycled login changes nothing) or leaves the installation; when the App is no longer installed on the repository;
and when the repository is gone or archived. A paused link gives no token and stays paused until somebody with access links it
again. GitHub not answering, or asking to wait, pauses nothing: nothing is read until it answers.

A token is given only after a look at GitHub made at that moment. The project page reuses a look for up to a minute.

## What GitHub is asked

For a chat the service mints an installation token limited to the one linked repository, with `contents`, `metadata`, `issues`
and `pull_requests` **read**, whatever the App itself holds. It ends after an hour. It is given to the code reader alone and is
never in a model's hands, a log or a container that runs code.

A person's own token is used to show them what they may link and to read the open work of a GitHub tracker link. It is sealed
with the vault's key, renewed when it expires, and revoked on GitHub when the person signs out.

## GitHub as a tracker

A project's `trackerLinks` can hold the issues of a repository or a Projects board of an organisation
(`server: github`, `kind: github`). They show under Open work like a Linear or Jira project, read on every load with each
person's own sign-in: who has none, or does not see the repository on GitHub, is told so. A Projects board owned by a user
account, not an organisation, is not offered: GitHub gives an App no access to it.

## The interface

Loopback, on the Settings service's port. The identity of the projects service and of the code reader is a chat's: it must name the project, or the answer is "not found". The head presents `SETTINGS_API_KEY` and an identity of audience `settings`; the
projects service presents its own key with audience `projects`, for the list alone; the code reader presents
`CODE_READER_API_KEY` with audience `code-read`, for the list and the token.

| Call | Answers |
| -- | -- |
| `GET /v1/repositories?project=<id>` | `{ repositories: [{ id, repositoryId, fullName, private, branch, folder, state, reason?, checked?, checkedAt, lastCommit? }], canLink }`. `checked: false` marks a state GitHub could not be asked about; `checkedAt` is when it last confirmed the link reads |
| `POST /v1/repositories/<id>/token { project }` | `{ token, expiresAt, fullName, repositoryId, branch, folder }`; `409 { code: "paused", reason }`; `502 { code: "unavailable" }` |

`src/services/code/access-client.mjs` is the two calls as the code reader makes them. When a link is removed, or a project
deleted, the reader is told (`POST /v1/forget` on its port) so that its copy goes too.

A project chat's block names the linked repositories with branch and folder, and says which are paused and why;
`project_repositories` on the projects server answers their latest commit and its date.

## What is kept, and erasing a person

| Where | What | Whose |
| -- | -- | -- |
| `chatprojects.repositories` (head's database) | the links: repository, branch, folder, state, when GitHub last confirmed it, and who linked it (user id, GitHub account id and login) | the project's; the linker's id and login are theirs |
| `veragithubaccounts` (head's database) | one person's GitHub id, login and sealed user token | the person's |
| `veragithubflows` (head's database) | a sign-in or an App's creation in progress, at most an hour | the person who started it |
| tenant file and vault | the App's id, client id, private key and client secret | the installation's |

The database collections are in the backup with the rest of the database, and the token needs that person's key to open. Ending
a person's access signs them out of GitHub and pauses their links. Erasing a person is
`repositories.forgetPerson(userId, { erase: true })`: it revokes and deletes their sign-in, drops their flows, pauses their links
and takes their GitHub id and login off them.
