# Vera documentation

Pick the door that matches what you are doing. Every page sits behind exactly one.

| You want to | Door |
| --- | --- |
| talk to Vera and get things done | [Use](use/README.md) |
| run an installation from its Settings: people, sign-in, connectors | [Administer](administer/README.md) |
| install Vera on a server of your own | [Self-host](self-host/README.md) |
| keep an installation running: backups, updates, the command line | [Operate](operate/README.md) |
| change Vera's code, or understand how a part works | [Develop](develop/README.md) |

To get going: [install Vera](self-host/install.md), or [contribute](../CONTRIBUTING.md).

A page belongs under the folder of its reader and is listed on that folder's `README.md`.

`use/` and `administer/` are the guide, which Vera also answers from: every page is written in English and in Italian (`it/<same name>.md`, listed on `it/README.md`), except a technical reference, which says `<!-- reference: English only -->` on its first line. `pnpm run check` fails on a page one language lacks, and on an Italian page whose English one a later commit changed, unless that commit's message has a line `Italian: unchanged` or the English page reads again as it did. A pull request that adds or changes a string a person reads (the head's English and Italian catalogues) or adds a settings field, and touches no page of either, fails its `check` job, unless its body or a commit says `Docs: none, <reason>`; a merge from upstream is not held. The pictures are taken again with `npm run e2e:guide` in `apps/librechat`, after a build. `pnpm run check` (`deploy/ci/docs-check.mjs`) fails on a relative link, anchor or quoted section (`page.md`, "Section") that leads nowhere, on a page outside the five folders or not listed, on a pointer in the code to a page that moved, and on a setting, variable, command, service, `/api` or `/v1` route or file that no longer exists. Those names are read only in backticks and fenced blocks, settings only in `yaml` blocks and on pages that speak of `tenant.yaml`; command flags, other routes and names without backticks are not checked. A line that names something gone on purpose ends with `<!-- historic -->`; the same comment on a line of its own covers the paragraph or block below it, and on a heading line the whole section. `<!-- external -->` does the same for another program's key, file or command. Links are checked on marked lines too.
