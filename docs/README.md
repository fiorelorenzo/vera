# Vera documentation

Pick the door that matches what you are doing. Every page sits behind exactly one.

| You want to | Door |
| --- | --- |
| talk to Vera and get things done | [Use](use/README.md) |
| run an installation from its Settings: people, sign-in, connectors | [Administer](administer/README.md) |
| install Vera on a server of your own | [Self-host](self-host/README.md) |
| keep an installation running: backups, updates, the command line | [Operate](operate/README.md) |
| change Vera's code, or understand how a part works | [Develop](develop/README.md) |

A page belongs under the folder of its reader and is listed on that folder's `README.md`. `pnpm run check` fails on a dead link, on a setting, command, service, route or file that no longer exists, and on a page outside the five folders or not listed (`deploy/ci/docs-check.mjs`). A line that names something gone on purpose ends with `<!-- historic -->`; the same comment on a line of its own covers the paragraph or block below it, and on a heading line the whole section. `<!-- external -->` does the same for another program's key, file or command.
