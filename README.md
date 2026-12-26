# Vera

Vera is a self-hosted AI assistant for a person or a small team. You talk to it in a chat on the web or on your phone, it remembers what matters, it can run scripts on files in a sandbox and drive a browser for you, and every action that changes something outside the chat waits for your approval.

It runs on your own server, from one Docker command, and it keeps its tools, its credentials and its memory behind gates that the model cannot talk its way past.

<!-- Screenshot goes here: save it as docs/images/vera.png and add an image line for it. -->

## What it does

- **Voices.** An installation has one or more voices: agents in the chat's picker, each with its own prompt, its own picture and its own tools, and nothing else. A voice for one identity (your mail, a client's tracker) cannot reach another identity's tools, because they are never mounted on it.
- **Memory.** Each person has a long-term archive (Hindsight, self-hosted), and the installation has one for the group. Every agent reaches memory through one gate that binds it to its person's archive, so nobody holds the memory key. A write to the group's archive shows an approval card first.
- **A sandbox.** A voice has a file area of its own and can run a script in a container that is thrown away after each call, with the keys you granted that call and no more. It runs files and scripts, never repository changes: those are done with your own tools. A broad question gets a researched answer from the web.
- **A browser, with approvals.** A voice can drive a real Chrome in a container that reaches only the hosts you list. Anything that changes something on a page asks you in the chat first, and a password is typed into a page by the guard, never read by the model.
- **A secrets broker.** A key your machines need (an API key, a whole `.env`) is stored sealed on the server and handed only to a machine you named, for the person you named, with every read audited.
- **Approvals everywhere.** A write tool (send a mail, post a message, delete) pauses outside the model until you press approve. Which tools ask is set in the tenant's file, and a tenant can make every tool it has not classified ask too.
- **Settings in the head.** Models and accounts, connectors, voices, people and roles, backups and updates are changed from the Settings area, with a history you can undo and an audit trail.

The head, the part you see, is a fork of [LibreChat](https://github.com/danny-avila/LibreChat) kept in `apps/librechat`.

## Install

You need a Linux machine with Docker, a domain that points at it (ports 80 and 443 open for the default certificate setup), 4 GB of memory for the `minimal` preset and 8 GB with memory and the other services, and a model: an Anthropic API key, or a gateway that speaks the Anthropic Messages API.

`deploy/install/install.sh` is the only part that runs on the host. It gets the product images, then starts the installer, `veractl install`, in a container. The installer asks for the domain and the first admin, sets up TLS, creates the credentials and starts every service as a container. From a clone of this repository:

```sh
git clone https://github.com/fiorelorenzo/vera vera && cd vera

# the head's base image, built from apps/librechat (several minutes the first time)
node deploy/fork/base-image.mjs

# the installer builds the other images from this checkout and starts everything;
# use the tag the previous command printed, vera-librechat:<tag>
ANTHROPIC_API_KEY=sk-ant-... ./deploy/install/install.sh --source . \
    --head-image vera-librechat:<tag> \
    --domain vera.example.com --admin-email you@example.com
```

When it ends the head answers on your domain. If you did not give the first admin's password, the installer generates one and prints it once. Sign in, and finish the setup from Settings. A secret is never an option on the command line: the key comes from the environment, a file or a prompt.

A published release installs from a registry without a checkout: `install.sh --registry ghcr.io/<owner> --release <version> --domain ... --admin-email ...`. Presets (`--features minimal|standard|full`), TLS choices, backups, updates, rollbacks and pins are in [docs/install.md](docs/install.md).

## Repository layout

```
src/                 the product's own code: plain Node ES modules, no build step
  tenant/            the tenant.yaml schema, its loader and the access rules
  render/            tenant.yaml to librechat.yaml, env files, prompts, legal pages, avatars
  secrets/           the vault, the signed identity, credential reading
  providers/         model providers, the subscription proxy client, usage windows
  install/           the installer, backup and restore, update and rollback, the Docker guards
  cli/               veractl, the admin command line
  browsers/          browser profiles in containers
  services/<name>/   one directory per service of the installation (escalation, settings, workspace, ...)
  shared/            small helpers several areas use
guard/               the browser guard that sits in front of a browser's tools
connect/             `vera`, the client that keeps a person's own machine in step with Vera
sidecars/            the small programs that run beside third-party images (Google, WhatsApp, Telegram)
skills/              the product's own skills: shared, head
apps/librechat/      the head: a fork of LibreChat
deploy/              compose file, installer, overlay build, fork sync, pins, browser image
examples/tenants/    a complete invented tenant to copy
tools/               evals, proofs and the CI boot check
docs/                this documentation
```

## Documentation

- [docs/install.md](docs/install.md): installing, presets, public access, backup and restore, updates, pins, operating it.
- Runbooks: [AWS EC2](docs/install-aws.md), [Azure VM](docs/install-azure.md), [a server of your own](docs/install-own-server.md).
- [docs/architecture.md](docs/architecture.md): the layers, what talks to what, and where state lives.
- [docs/tenants.md](docs/tenants.md): the reference for `tenant.yaml`, the file that describes one deployment. [examples/tenants/example/](examples/tenants/example/) is a complete invented one to copy.
- [docs/cli.md](docs/cli.md): `veractl`, the command line that installs, renders, syncs, checks, backs up and updates a deployment.
- [docs/multi-user.md](docs/multi-user.md): people, roles, what each may do, and who owns what.
- [docs/outside-doors.md](docs/outside-doors.md): every way into an installation from outside, what each must refuse and the test that proves it.
- [docs/sign-in.md](docs/sign-in.md): company sign-in through Google, Microsoft Entra ID or another OpenID Connect provider: setup, install, changing an installation to it.
- [docs/usage.md](docs/usage.md) and [docs/scheduling.md](docs/scheduling.md): the spend ledger and the limit windows, and scheduled chats.
- [docs/skills.md](docs/skills.md): the skills Vera uses and the loop that learns new ones.
- [docs/write-approval-gate.md](docs/write-approval-gate.md), [docs/servers/browser.md](docs/servers/browser.md), [docs/servers/hindsight.md](docs/servers/hindsight.md) and [docs/servers/settings.md](docs/servers/settings.md): the approval gate, the browser guard, the memory gate and the Settings service.
- [docs/servers/workspace.md](docs/servers/workspace.md): the file area and the sandbox a voice runs scripts in.
- [docs/servers/code-access.md](docs/servers/code-access.md): linking GitHub repositories to a project, who reads them, and the GitHub App.
- [docs/servers/code-reader.md](docs/servers/code-reader.md): the read-only copies of the repositories projects link.
- [docs/servers/file-storage.md](docs/servers/file-storage.md): where the head keeps uploads, pictures and avatars, and what an S3 bucket does to them.
- [docs/fork.md](docs/fork.md): the LibreChat fork and how upstream comes in, and [docs/head/](docs/head/) for the head's features.
- [docs/decisions.md](docs/decisions.md): the design decisions, grouped by surface, each with its reason.
- [AGENTS.md](AGENTS.md): orientation for coding agents and for anyone who works in this repository.

## Contributing and security

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Please report a vulnerability privately, as [SECURITY.md](SECURITY.md) says, and follow the [code of conduct](CODE_OF_CONDUCT.md).

## License

Vera is licensed under the GNU Affero General Public License v3.0 only ([LICENSE](LICENSE)). The head in `apps/librechat` is a fork of [LibreChat](https://github.com/danny-avila/LibreChat), which is MIT-licensed; its own [license notice](apps/librechat/LICENSE) is kept with it, and its authors have the credit for the chat interface Vera is built on.
