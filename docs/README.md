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

A page belongs under the folder of its reader and is listed on that folder's `README.md`. `pnpm run check` (`deploy/ci/docs-check.mjs`) fails on a relative link, anchor or quoted section (`page.md`, "Section") that leads nowhere, on a page outside the five folders or not listed, on a pointer in the code to a page that moved, and on a setting, variable, command, service, `/api` or `/v1` route or file that no longer exists. Those names are read only in backticks and fenced blocks, settings only in `yaml` blocks and on pages that speak of `tenant.yaml`; command flags, other routes and names without backticks are not checked. A line that names something gone on purpose ends with `<!-- historic -->`; the same comment on a line of its own covers the paragraph or block below it, and on a heading line the whole section. `<!-- external -->` does the same for another program's key, file or command. Links are checked on marked lines too.
